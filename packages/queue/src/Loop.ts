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
// A fork PR is the Rust's too: it merges only at a head its lane entry holds (`heads`), the one
// its label went on at and each the queue published itself. The pin is the head the `labeled`
// webhook recorded (`Queue.labeled`); a fork's head is its pull ref. Without webhooks no fork is
// queued, runs or merges: nothing then says which head a maintainer labeled, and the Rust's
// first-sight pin let the author's push before the first read merge. Every decision about a fork
// reads its pin through one function (`forkLabelling`), which has none without webhooks: its join,
// each step of its job, and the screening of its merge. The PR is told webhooks are needed. A
// read that finds the PR at no pin waits for it `PIN_WAIT` from the first
// read that waited; the wait's start is stored (`fork_waits`), the one thing forks store, and goes
// when the PR joins or is dropped, or a read finds it unlabeled. A fork pushed to is dropped, its
// labels off as an ejection's: in the tick's sync, or by the job's step. It is never batched,
// fixed, run with an agent, or queued again by a push.
//
// A pin counts only while the labelling that made it stands, where the Rust's outlived its label,
// and whether it stands is asked of GitHub when it matters, not inferred from the store: the pin's
// row keeps the labelling's time, and the PR's timeline, read with the PR, must show that
// labelling as the last thing that happened to the trigger label (`pinStanding`). GitHub cannot
// put on a label that is on, so a second labelling always follows an unlabelling: the pin stands
// when the trigger's last event is a labelling inside a window around the pin's time
// (`LABEL_TIME_LATE` before it to `LABEL_TIME_EARLY` after), no other event of the trigger falls
// in it, after it, or in the `LABEL_QUIET` before it, and the read has not cut that off
// (`TIMELINE_EVENTS`). Anything it cannot tell apart fails closed, and the fork is told so: at
// once when no later read could mend it (`ambiguous`), with what to do: wait `LABEL_QUIET` after
// the label came off, then label again. It is asked when a fork would join, at each sync of its entry and each step of its job, and in
// `mayMerge`. A read behind the pin's labelling (`lags`) is waited for, `PIN_WAIT` at most, by a
// fork about to join and by its job alike; a queued fork keeps its place meanwhile. A label a repo
// admin renames or deletes leaves no pin of its names standing (`Queue.labelChanged`): GitHub
// sends no `unlabeled` for it, and the PR's past events take the label's new name. A `labeled`
// delivery of those names from before the change, late or replayed, pins nothing after it: each
// name keeps the change's time, `LABEL_QUIET` on, in the repo's meta (`labelChangedKey`).
//
// Every ask of a merge goes through one function, `askMerge`, which asks `mayMerge` first: each PR
// open, labeled and on no hold; the unit the shape it was; merging into the trunk it was queued,
// rebased and checked for; its top at the head; no review holding it; a fork's head one its entry
// holds and its pin standing; all as GitHub shows it at that moment. The read of the PRs that says
// where they merge, that each is open and labeled, and that a fork's pin stands, is the last
// request before the ask: the pull ref, the stack and the review gate are asked before it. There
// is no other call to merge: the job's
// first ask, its ask again after a refused method, and a resumed merge's first and again. The job
// screens the PR before too, to end it as its state calls for; the ask passes `mayMerge` whatever
// the caller checked. A queued fork whose labelling no longer stands, or whose pin is not the head
// it joined at, leaves as unpinned.
// Clearing rows is housekeeping: the `unlabeled` delivery, the queue's own removals, and a read
// that finds a row of another label, or a day old for a PR not labeled; a row nobody cleared
// merges nothing. Deliveries are ordered by their labelling's time: an older one never replaces a
// newer pin, nor clears one.
//
// Assumed of GitHub, never yet checked against it (the live checks under "at cutover" set them):
// a `labeled` delivery's `pull_request.updated_at` is within `LABEL_TIME_LATE` after, and
// `LABEL_TIME_EARLY` before, its labelling's `createdAt`, for a fork to join; and never more than
// `LABEL_QUIET` after it, for no fork to merge a head it was not labeled at. A delivery past the
// first bounds is never matched to its labelling; one up to `LABEL_QUIET` late is never matched to
// a later one either, as that one's unlabelling falls in the quiet before it; GraphQL's `timelineItems(last: 20,
// itemTypes: [LABELED_EVENT, UNLABELED_EVENT])` lists every label's events in order, and is read
// with the PR as consistently as its labels. A mismatch fails closed: the pin does not stand, the
// fork waits up to `PIN_WAIT` (not at all when no later read could mend it) and is dropped as
// unpinned, never merged, with a comment that says what MergeLoop could not tell. A fork's author can flood the timeline (a labeler bot reacting to its
// title or files) only to make it wait and leave, never to make it merge.
//
// What a fork PR may cost the queue is bounded by counting the cost, however each job ended:
// - Counted: each job it starts and each rebase, 1 each, at most `FORK_SPEND` (16) a labelling.
// - Where: `job_errors`, row (`FORK_FAILURES`, PR): `since` the labelling's time, `spent` the sum.
// - Cleared: by a new labelling or a merge; a day after the labelling, once the PR is unlabeled.
// Nothing counted happens past the bound: a start, or a job's rebase, that would pass it ejects
// the fork instead. A failure on the trunk's clock gives back what its run spent, once, as that
// clock bounds it; an ejection GitHub fails is tried again as one. The author can make no
// labelling. A healthy run spends 2, 3 when the trunk moves once (a second move ejects any PR). A
// job of a fork that ends by its author's doing (a refused push, a draft, edits off, a retarget, a
// close and reopen) is retried, and spends again. Its time at a lane's head is the runs' own bounds (`CHECKS_TIMEOUT` a published
// head, at most 2 rebases a run), times the runs its spend allows.
//
// A unit whose label write GitHub refuses in a sync is set aside for the tick, as one the read
// left. A stack with a PR from a fork reaching a job, a job's step or a merge's screening is a
// defect that fails the step: the sync ejects such a stack or sets it aside, and no guard acts on
// one quietly. A running PR that becomes a stack's layer restarts.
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
//   (`recheck.test.ts`, F8).
// - A merge resumed on a read that still shows its PR open is asked for again, as the Rust's
//   `resume_merge` asks; GitHub answers it merged or refuses it.
// - An eviction between a fork stack's labels and the tick's commit leaves its layers carrying
//   `failed`, neither the trigger, and nothing said; nothing reads them again. The Rust's crash
//   between its labels and its exits leaves the same (`crashSafety.test.ts`, `forkStackUnsaid`).
// - A stack merge GitHub lands in part, and a cut right after it: the replay reads the landed
//   layer as left, and the open ones leave and join again, where the run not cut keeps their
//   place. Both paths are the Rust's (`crashSafety.test.ts`, `prefixReplayedAsLeft`).
// - F6: a resumed stack merge where only a lower layer landed records that layer as merged
//   outside, with a comment saying so, and leaves its trigger label on it; the upper layers run
//   again and merge (`stacksReview.test.ts`).
// - F7: a resumed stack merge checks only the top layer's head: a push to a lower layer while the
//   queue was down is merged with the stack unrebased (`stacksReview.test.ts`). To fix first.
// - F8: a re-queue of an upper stack layer reads the branch rules of the layer beneath it, which
//   has none, not the trunk's: a failed or pending required check does not hold it back
//   (`stacksReview.test.ts`). To fix first.
// - F9: a layer unstacked while it keeps its label leaves the stack's entry as dequeued after it
//   joined on its own, so when it merges no merged exit is recorded (`stacksReview.test.ts`).
// - F10: a stack half labeled, then a person takes the label off the layer they labeled, is
//   labeled again whole and merges: its entry never saved which layers were labeled.
// - F11: a fork layer stacked on a queued stack leaves twice in its history, ejected and
//   dequeued (`stacksReview.test.ts`).
// - A stack's ejection GitHub refuses after one layer lost the trigger reads, on the step tried
//   again, as a person taking the stack out: it leaves cancelled, `failed` on every layer and its
//   retry mark kept, as the Rust's does (`stacks.test.ts`, a `fails` test). So does an eviction
//   there (`crashSafety.test.ts`, `ejectedReadAsCancelled`).
// - An ejection tried again does not see a push since its first try: the Rust's next tick ran the
//   job again on the new head (`recheck.test.ts`, a `fails` test). Its first try may not see one,
//   as the Rust's `pushDuringInitialRebaseDoesNotBlameTheUnjudgedFix` holds, and a try cannot
//   tell itself from the first without state.
// - An eviction between a fork drop's labels and the tick's commit leaves a fork not yet queued
//   out with nothing said, and a queued one as a person's removal; one between a fork drop's
//   labels and its job step's commit reads as a person's removal, as an ejection's. The Rust's
//   crash there leaves the drop recorded. The pin's row stays, and counts for nothing
//   (`crashSafety.test.ts`, `forkDropUnsaid`, `syncDropReadAsLeft`, `pushedReadAsCancelled`).
//
// The fork property's residue, each shown by `forkSearch3.test.ts` and a test:
// - V6: the label taken off just before a merge is asked, its `unlabeled` delivery lost or late,
//   on reads of GitHub (the snapshot and the PR's own) that still show the label and its timeline:
//   the merge goes. Inherent to reading GitHub; bounded by how far a read lags, and GitHub refuses
//   a merge at another head (`forksReview.test.ts`, a `fails` test).
// - The timeline lagging the labels on one and the same read, both deliveries lost or late: an old
//   labelling still reads as the last. Whether GitHub can do this is the third live check; until
//   then it stands beside V6.
// - A trigger renamed in the config: a delivery of the new name before the next read is not taken,
//   and the fork is dropped as unpinned (`forksReview2.test.ts`, N8). It must be labeled again.
// - A fork labeled over a day ago, closed while a read ran and reopened: its pin was swept with
//   the PRs not labeled, and it is dropped as unpinned (`forksReview2.test.ts`, N10).
// - A label renamed or deleted with GitHub's `label` delivery lost. Another label went on the new
//   head inside the tie's window of the pin's delivery time (`LABEL_TIME_LATE` before it to
//   `LABEL_TIME_EARLY` after); then, at any time after, even hours, a repo admin renames the
//   trigger away and that label to the trigger, with no `label` delivery arriving: the trigger's
//   history shows only that labelling, in the window, and the pin stands for the old head
//   (`forksReview4.test.ts`, F15c, a `fails` test). Needs: a maintainer's label on the new head
//   within those seconds, a repo admin's two renames, both `label` deliveries lost, and the
//   author's push back. So does the trigger deleted and made again, put on at the new head, its
//   `label` and `labeled` deliveries both lost (`forkSearch4.test.ts`, E2).
// - A `labeled` delivery whose `pull_request.updated_at` GitHub stamps more than `LABEL_QUIET`
//   after its labelling (`forksReview4.test.ts`, P1, a `fails` test; `forkSearch4.test.ts`, D2).
//   An ordinary late delivery cannot: its payload is fixed when GitHub makes it (live check 7).
//   Needs GitHub itself to stamp it so, the label off and on again past the quiet, and the
//   author's push back; the first live check aborts on it.
// - A sandbox's own failure inside a fork's job reports as a refused push does: what the job
//   returns cannot tell them apart, so it spends of `FORK_SPEND` with no refund. A job timing out,
//   or failing to start, is told apart, and counts on the trunk's clock.
// - A retarget in the one request between the screening's last read and GitHub's merge, which
//   takes no expected base: the merge goes into the new base. Beside V6; needs the author's
//   retarget to land within that request's round trip.
//
// At cutover:
// - Queued forks are not carried. The Rust's pin table has no time of labelling, so no pin of it
//   can stand, and none is migrated: nothing merges from a carried pin (`forksReview4.test.ts`,
//   F20). A fork PR still labeled at cutover joins no lane: the tick's `forkPin` finds no pin,
//   waits `PIN_WAIT` from its first read, and drops it as unpinned, its labels off, with a comment
//   asking a maintainer to wait `LABEL_QUIET` and add the label again. With webhooks live, that
//   labelling is pinned and the fork joins. A lane entry carried anyway with no heads leaves the
//   same way at its next read.
// - The assumptions above must be checked against a live repo before forks are trusted. Each check
//   needs: a test repo with the App installed, subscribed to the `pull_request` and `label`
//   events, and webhooks delivered to a logging endpoint; a second account with a fork of it and
//   an open PR from that fork; a maintainer's token; a repo admin's token; and the GraphQL query
//   the queue reads a PR with. Log for each delivery its `X-GitHub-Event`, `X-GitHub-Delivery`,
//   `action`, `label.name`, `changes.name.from`, `pull_request.updated_at` and
//   `pull_request.head.sha`, and the time it was received. Any result marked ABORT switches forks
//   off until the code is changed for it.
//   1. Time: put the trigger on and off the PR 40 times, by the UI and by
//      `POST`/`DELETE /repos/{o}/{r}/issues/{n}/labels`, 5s apart. For each, read the PR's
//      `timelineItems(last: 20, itemTypes: [LABELED_EVENT, UNLABELED_EVENT])` and pair each event
//      with its `labeled` or `unlabeled` delivery. Record `updated_at - createdAt` for both kinds.
//      ABORT if any is more than `LABEL_QUIET` after, or `LABEL_QUIET` before; set
//      `LABEL_TIME_LATE` and `LABEL_TIME_EARLY` to cover every one seen, each under `LABEL_QUIET`.
//   2. Edits at once: label the PR while the fork's author comments, edits the title and pushes,
//      scripted to land at offsets from -500ms to +500ms of the label's request, logging the head
//      before and after each push; and add two labels in one `POST`. ABORT if a `labeled`
//      payload's `head.sha` is a commit pushed after the label went on, or if `updated_at` runs
//      more than `LABEL_QUIET` past `createdAt`. Past `LABEL_TIME_LATE` but within it, record it:
//      such edits make the fork wait and leave, never merge.
//   3. Read at once: on each `POST` or `DELETE` of the trigger, poll from that request's response
//      at 0ms, 200ms, 1s and 2s, and again on each `labeled` and `unlabeled` delivery at the same
//      offsets, by both queries the queue makes (the repo's labeled PRs, and the PR alone). ABORT
//      if a read's `labels` shows the change and its `timelineItems` does not (the timeline lagging
//      the labels); then the residue beside V6 is real.
//   4. Duplicate add: with the trigger on, add it again by REST and by GraphQL
//      `addLabelsToLabelable`. ABORT if a `LabeledEvent` or a `labeled` delivery comes of it: the
//      tie assumes a second labelling always follows an unlabelling.
//   5. Rename and delete, as the repo admin: rename the trigger (and once by case alone,
//      `mergeloop` to `MergeLoop`), then delete it and make it again, the PR labeled each time.
//      ABORT if: no `label` delivery (`X-GitHub-Event: label`) comes of a rename, its `action` is
//      not `edited`, or its `changes.name.from` and `label.name` are not the old and new names; no
//      `label` delivery with `action: deleted` and `label.name` comes of the delete; or, after the
//      delete, a `LabeledEvent` in the PR's `timelineItems(last: 20)` still names the trigger.
//      Record, in the raw GraphQL JSON, whether a deleted label's events stay as `label: null`
//      nodes (still taking a place among the 20) or vanish, and what the label made again shows:
//      `Queue.labelChanged` and the timeline's reader rest on both.
//   6. Truncation: after the trigger's labelling, add and remove 20 other labels (40 events).
//      ABORT if `timelineItems(last: 20)` returns fewer than 20 items while the trigger's event is
//      no longer among them: `cutOff` takes a short list for the whole history. That it no longer
//      shows the trigger's event, with 20 returned, is as assumed.
//   7. Redelivery: redeliver a `labeled` delivery minutes later, after a comment and a push, by the
//      App's settings or `POST /app/hook/deliveries/{id}/attempts`. ABORT if its `updated_at` or
//      `head.sha` is not the original's.
//   8. Pull ref: push to the fork and poll `GET /repos/{o}/{r}/git/ref/pull/{n}/head` every 100ms,
//      as `pullHead` reads it; push a rebase by `--force-with-lease` too. Record how long it takes
//      to show each push. Then label the PR right after a push. ABORT if any takes longer than
//      `PULL_REF_WAIT`, or a `labeled` payload's `head.sha` is one the pull ref has yet to show
//      after `PIN_WAIT`.
//   9. Case: name the repo's label `MergeLoop` with `label: mergeloop` in the config. Record what
//      the payload, `labels` and the events call it, and whether a case-only rename sends a
//      `label` delivery (check 5): a difference fails closed (the fork waits and leaves), never
//      open.
// - The server, wired to this, keeps `Queue.labeled`'s contract: every fork PR's `labeled` and
//   `unlabeled` delivery, each with its payload's `pull_request.updated_at`; every `label` delivery
//   that renames or deletes a label to `Queue.labelChanged` (`edited`: `changes.name.from` and
//   `label.name`; `deleted`: `label.name`); the table never written otherwise.
//
// Where it differs from the Rust otherwise: comments go out after the commit, a merge's after its
// labels; the body names the closed issues before the merge as the Rust's, and a merged PR loses
// its failed label too; an ejection's failed label goes on before any trigger label comes off; an
// ejection decided without a read of the PR reads it first; a cancel writes no label a PR lacks; a
// re-queue judges the branch's head; the re-queue reads `REQUEUE_CHUNK` failed PRs a tick; a stack
// gets the trigger on every layer before any loses a stale `failed`; a stack layer's exit keeps
// the summary its entry saved, where the Rust's kept the tick's read. For a fork: the wait for its
// pin is stored, where the Rust's restarted with the process; a drop GitHub refuses records
// nothing and its wait goes on, where the Rust's recorded the drop and waited afresh; a fork's
// drop or ejection is a tick's to write, never the read while a job runs; a label named as a retry
// mark is no pin, where the Rust's overwrote the mark with it; a fork drop takes its priority
// label off before the trigger. On purpose, for the Rust's known bugs: a pin stands only while
// the PR's timeline shows its labelling last, asked at the join, each sync, each job step and every
// ask of a merge; deliveries are ordered by their labelling's time; a queued fork whose pin no
// longer stands leaves, its job stops, and a resumed merge is not asked; a merge asked again after
// a refused method is screened again; a fork's checks are its published head's, its pull ref given
// `PULL_REF_WAIT`; a fork's jobs and rebases bounded by `FORK_SPEND` a labelling, however they
// end; a refused label write in a sync sets the unit aside; a running PR that becomes a stack's
// layer restarts; only the trigger's pins are kept, and a trigger named as a retry mark is a config
// error. And: one screening for every ask of a merge; the tie's window and its fail-closed
// ambiguity; an outage on the trunk's clock, spending nothing of a fork's;
// a pull ref not showing the queue's push, or a head put back, fails the job where the Rust's
// rebased again; a fork's spend kept across trunks; a retry mark's name refused in any case. And:
// a merge only into the trunk it was queued for, the review gate asked again before an ask again;
// no fork without webhooks, where the Rust's pinned its head at first sight; an entry with no head
// leaves; a fork's spend keyed by its PR and its labelling; a lagging read waited for in the job,
// never by an ejection's read; a renamed or deleted label's pins cleared, and its old deliveries
// refused; the quiet before a labelling, and a labelling inside it dropped at once with what to
// do; the screening's read of the PRs the last request before the merge.
import {
  Closing,
  Hold,
  Job,
  Lane,
  type PrNumber,
  RepoConfig,
  type RepoName,
} from "@mergeloop/core";
import {
  Checks,
  GitHub,
  type GitHubError,
  type GitHubRateLimited,
  PullRequest,
} from "@mergeloop/github";
import { FORK_FAILURES, QueueStore, RepoStore, type StoreError } from "@mergeloop/store";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { META, metaNumber } from "./Meta.ts";
import {
  decodeJob,
  decodeMerge,
  decodeReason,
  decodeSettings,
  encodeJob,
  encodeMerge,
  encodeReason,
  encodeSettings,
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
  type Task,
} from "./Sandbox.ts";
import {
  type Analytics,
  Billing,
  Builders,
  Flakes,
  NotPorted,
  Prep,
  QueueConfig,
  RepoStatus,
  ReviewGate,
  Workspace,
} from "./Seams.ts";
import { Pending, sameLane } from "./Step.ts";

export const CHECKS_POLL = Duration.seconds(15);
/** With no required checks, how long after a publish its checks may first count as green. */
export const NO_CHECKS_GRACE = Duration.seconds(120);
/** How long a PR's job may keep failing on errors outside it before the PR is ejected. */
export const JOB_ERRORS_FOR = Duration.minutes(30);
/**
 * What a fork PR may spend of the queue for one labelling: its jobs started and its rebases, one
 * each, however each job ended. Its author can end a job at will (a refused push, a draft, edits
 * switched off, a retarget, a close and reopen): past this, the fork is ejected at its next start.
 * A job that fails outside it, on the trunk's clock, gives its spend back. A clean run spends 2.
 */
export const FORK_SPEND = 16;
/** How often to ask GitHub how a pending merge went: the Rust's poll inside `merge`. */
export const MERGE_STATUS_POLL = Duration.seconds(2);
/**
 * How long GitHub's asynchronous merge may stay pending: then the job fails. The Rust polled it
 * forever, holding the lane; this differs on purpose.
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

/**
 * A fork's job failed by what its author can cause: the push to its fork refused, its pull ref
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
  | ForkRefused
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
    case "ForkRefused":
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
 * bottom to top. In the order of `labeled`, a stack where its first labeled layer is.
 */
const units = (
  repo: RepoName,
  labeled: ReadonlyArray<PullRequest.PullRequest>,
): Effect.Effect<Array<Unit>, GitHubError, GitHub> =>
  Effect.gen(function* () {
    const gh = yield* GitHub;
    const out: Array<Unit> = [];
    for (const pr of labeled) {
      if (Option.isNone(pr.stack)) {
        out.push({ number: pr.number, base: pr.baseRefName, layers: [pr], stacked: false });
        continue;
      }
      const stack = pr.stack.value;
      if (out.some((u) => u.number === stack.number)) continue;
      const layers: Array<PullRequest.PullRequest> = [];
      for (const n of yield* gh.stackLayers(repo, stack.number)) {
        layers.push(labeled.find((l) => l.number === n) ?? (yield* gh.pullRequest(repo, n)));
      }
      if (layers.length === 0) continue;
      out.push({ number: stack.number, base: stack.baseRefName, layers, stacked: true });
    }
    return out;
  });

/**
 * Rust's `label_layers`: the trigger label on every layer of each stack in `us`, so a workflow
 * that runs its checks only on a labeled PR runs them on each layer the stack merges, and a stale
 * failed label off. A layer the stack's entry saved as labeled, now without the label, had it
 * taken off by a person: the stack leaves the queue, and its other layers lose the label too. A
 * stack with a PR from a fork is left as it is: its sync ejects it.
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
): Effect.Effect<
  { readonly kept: ReadonlyArray<Unit>; readonly left: ReadonlyArray<PrNumber> },
  GitHubRateLimited,
  GitHub
> =>
  Effect.gen(function* () {
    const gh = yield* GitHub;
    const kept: Array<Unit> = [];
    const left: Array<PrNumber> = [];
    for (const unit of us) {
      if (!unit.stacked || unit.layers.some((pr) => pr.isCrossRepository)) {
        kept.push(unit);
        continue;
      }
      const queued = lanes.flatMap(([, lane]) =>
        lane.entries.filter((e) => e.number === unit.number).flatMap((e) => e.labeled),
      );
      const on = (pr: PullRequest.PullRequest) => PullRequest.hasLabel(pr, labels.trigger);
      const removed = unit.layers.some((pr) => !on(pr) && queued.includes(pr.number));
      const unlabeled = unit.layers.filter((pr) => !on(pr));
      const stale = unit.layers.filter((pr) => PullRequest.hasLabel(pr, labels.failed));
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
          ? Effect.forEach(unit.layers.filter(on), (pr) =>
              gh.removeLabel(repo, pr.number, labels.trigger),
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
        continue;
      }
      if (removed) continue;
      const layers = unit.layers.map((pr) => ({
        ...pr,
        labels: [
          ...pr.labels.filter((l) => l !== labels.failed && l !== labels.trigger),
          labels.trigger,
        ],
      }));
      kept.push({ ...unit, layers });
    }
    return { kept, left };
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
  lanes: ReadonlyArray<readonly [string, Lane.Lane]>;
  readonly gate: Option.Option<{ readonly reason: Hold.Hold; readonly comment: string }>;
  /** What each PR the read saw looks like: Rust's `ctx.prs`, which exits keep. */
  readonly summaries: Map<PrNumber, Lane.PrSummary>;
  /** Failed PRs with new heads are left to read: the tick runs again soon. */
  readonly moreToRequeue: boolean;
}

const laneOf = (read: RepoRead, base: string): string =>
  RepoConfig.queues(read.settings, base, read.snap.defaultBranch) ? base : read.snap.defaultBranch;

const trunks = (read: RepoRead): Array<string> => {
  const others = new Set<string>();
  for (const u of read.units) others.add(laneOf(read, u.base));
  for (const [trunk] of read.lanes) others.add(trunk);
  others.delete(read.snap.defaultBranch);
  return [read.snap.defaultBranch, ...[...others].sort()];
};

const unitsInto = (read: RepoRead, trunk: string): Array<Unit> => {
  const elsewhere = (n: PrNumber) =>
    read.lanes.some(([t, lane]) => t !== trunk && lane.entries.some((e) => e.number === n));
  return read.units.filter((u) => laneOf(read, u.base) === trunk && !elsewhere(u.number));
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
    const merged = yield* (yield* QueueStore).mergedRecently(p.now);
    let moreToRequeue = false;
    if (tick) {
      const failed = snap.failed.filter((pr) => !merged.includes(pr.number));
      const pass = yield* requeue(repo, failed, labels, p);
      moreToRequeue = pass.more;
      // So a PR queued again joins on this tick, read with its new labels, and not on the next.
      if (pass.requeued) snap = yield* gh.snapshot(repo, labels);
      // So people find the labels in GitHub's picker, not only in the docs.
      for (const spec of RepoConfig.labelSpecs(labels)) {
        if (snap.missingLabels.includes(spec.name)) yield* gh.createLabel(repo, spec);
      }
      p.forgetMerged(p.now);
    }
    const labeled = snap.labeled.filter((pr) => !merged.includes(pr.number));
    const lanes = yield* p.allLanes;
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
      const old = !shown.includes(pin.pr) && p.now - pin.at >= ms(KEEP_FOR);
      if (pin.label !== labels.trigger || old) p.clearLabelHead(pin.pr, pin.label);
    }
    // So is a fork's count of failures: kept while it is labeled, its count for good.
    for (const failing of yield* (yield* QueueStore).failingUnder(FORK_FAILURES)) {
      const old = !shown.includes(failing.pr) && p.now - failing.since >= ms(KEEP_FOR);
      if (old) p.clearFailing(FORK_FAILURES, failing.pr);
    }
    // A stack whose read still lists a layer seen merged waits for the read to catch up: one queued
    // keeps its entry as it was.
    const all = yield* units(repo, labeled);
    const lagging = all.filter((u) => u.layers.some((pr) => merged.includes(pr.number)));
    const read = all.filter((u) => !lagging.includes(u));
    const labelled = yield* labelLayers(repo, labels, read, lanes, tick);
    const us = labelled.kept;
    const left = [...labelled.left, ...lagging.map((u) => u.number)];
    const builders = yield* Builders;
    const summaries = new Map<PrNumber, Lane.PrSummary>();
    for (const [, lane] of lanes) yield* entrySummaries(lane.entries, summaries);
    for (const u of us) {
      for (const pr of u.layers) {
        summaries.set(pr.number, yield* builders.summary(pr.number, PullRequest.summary(pr)));
      }
    }
    const gate = yield* (yield* Billing).gate(snap.private);
    return Option.some({ settings, snap, units: us, left, lanes, gate, summaries, moreToRequeue });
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
          if (head === ejected || !(yield* passed(repo, pr.baseRefName, head))) return false;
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
 * labels keeps them. The failed label goes on every PR before the trigger label comes off any,
 * where the Rust takes it off first: no read between shows a PR with neither, nor a stack with a
 * layer unlabeled, which would read as a person taking it out of the queue.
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
): Effect.Effect<void, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const gh = yield* GitHub;
    const labels = RepoConfig.labels(settings);
    // An ejection for its checks is queued again once a newer head passes them.
    const marks = new Pending(`${p.key}/marks`, p.now);
    for (const [n, head] of prs) {
      const judged = reason === "checks-failed" ? Option.getOrElse(head, () => "") : "";
      marks.setLabelHead(n, retryKey(labels), judged);
    }
    yield* marks.commit(Option.none());
    for (const [n] of prs) yield* labelWrites(gh.addLabel(repo, n, labels.failed));
    // Only off a layer that carries it: one asked of a layer without it could only be refused, and
    // leave the PRs carrying `failed` with nothing said.
    for (const [n, , carrying] of prs) {
      if (carrying) yield* labelWrites(gh.removeLabel(repo, n, labels.trigger));
      p.clearLabelHead(n, labels.trigger);
    }
    for (const [n, head] of prs) {
      const again = forked
        ? forkAgain(labels.trigger, "to retry")
        : `Add \`${labels.trigger}\` again to retry.`;
      comment(p, n, `${why}\n\n${again}`);
      exit(p, summaries, trunk, n, "ejected", why, Option.some(reason), head);
    }
  });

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
      if (standing === "gone" || standing === "ambiguous") return unpinned(standing);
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
    // A labelling the timeline shows too close after another, or past what it lists, stays so:
    // no later read mends it, so nothing is waited for.
    if (standing === "ambiguous") return unpinned("ambiguous");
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
  return pr.labelEvents.length >= TIMELINE_EVENTS && oldest !== undefined && oldest.at >= since;
};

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
 */
const pinStanding = (
  row: Option.Option<{ readonly head: string; readonly at: number }>,
  pr: PullRequest.PullRequest,
  label: string,
): Standing => {
  if (Option.isNone(row)) return "gone";
  if (row.value.head === "") return "ambiguous";
  const at = row.value.at;
  const from = at - ms(LABEL_TIME_LATE);
  const until = at + ms(LABEL_TIME_EARLY);
  const events = pr.labelEvents.filter((e) => e.label === label);
  const last = events.at(-1);
  if (last === undefined || last.at < from) return cutOff(pr, from) ? "ambiguous" : "lags";
  if (last.at > until || last.kind !== "labeled") return "gone";
  const prev = events.at(-2);
  const lo = Math.min(last.at, at) - ms(LABEL_QUIET);
  if (prev !== undefined && prev.at >= lo) return "ambiguous";
  if (cutOff(pr, lo)) return "ambiguous";
  return "stands";
};

type Standing = "stands" | "lags" | "gone" | "ambiguous";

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
    return yield* p.labelling(pr, trigger);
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
 * did not happen, and the PR waited `PIN_WAIT` afresh.
 */
const dropFork = (
  repo: RepoName,
  p: Pending,
  settings: RepoConfig.RepoSettings,
  n: PrNumber,
  kind: string,
  why: string,
): Effect.Effect<void, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const gh = yield* GitHub;
    const labels = RepoConfig.labels(settings);
    // The priority label first: a stop between the two leaves the PR queued, for the next tick to
    // drop again, never out of the queue still carrying it. The Rust's took the trigger off first.
    yield* labelWrites(gh.removeLabel(repo, n, labels.priority));
    yield* labelWrites(gh.removeLabel(repo, n, labels.trigger));
    p.record(n, kind, why);
    p.endForkWait(n);
    p.clearLabelHead(n, labels.trigger);
    comment(
      p,
      n,
      `Dequeued: ${why}. MergeLoop merges a PR from a fork only as it was when its label went on. ${forkAgain(labels.trigger, "to queue it as it is now")}`,
    );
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
): Effect.Effect<Option.Option<Block>, GitHubError, GitHub> =>
  Effect.gen(function* () {
    const gh = yield* GitHub;
    if (yield* gh.awaitingApproval(repo, pr.headRefOid)) {
      return Option.some<Block>({ kind: "hold", hold: { kind: "workflow_approval" } });
    }
    if (!(yield* gh.behind(repo, trunkSha, pr.headRefOid))) return Option.none();
    if (yield* greenAndClean(repo, trunk, pr)) return Option.none();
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
    if (yield* gh.changesUnder(repo, pr.number, ".github/workflows/")) {
      return eject(
        `it is behind \`${trunk}\`, and it changes workflow files, which GitHub does not let MergeLoop push to a fork: ${rebaseIt}`,
      );
    }
    if (!pr.maintainerCanModify) {
      return Option.some<Block>({ kind: "hold", hold: { kind: "fork_edits_off", trunk } });
    }
    return Option.none();
  });

/**
 * Rust's `merged`, with `exit_once`. The PRs' labels come off before the step commits, as the
 * Rust's before it saves, the failed label too, which an ejection half written and overtaken may
 * have left: a merged PR carries none. Their comments go after the commit. The queue remembers
 * each merge for `MERGED_FOR`, for the reads that still show it open.
 */
/**
 * A fork's job starts: it spends one, counted for the labelling its pin is of. Whether it has spent
 * `FORK_SPEND` already, so is ejected rather than run. Only a labelling, which its author cannot
 * make, or a merge starts the count again.
 */
const spendForkStart = (
  p: Pending,
  pr: PrNumber,
  trigger: string,
): Effect.Effect<boolean, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const labelled = Option.map(yield* p.labelling(pr, trigger), (r) => r.at);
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

const overspentWhy = `its jobs and rebases since its label went on reached ${FORK_SPEND}, as its author can make them end at will`;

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
  prs: ReadonlyArray<PrNumber>,
  sha: string,
): Effect.Effect<void, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    for (const n of prs) {
      p.rememberMerged(n, p.now + ms(MERGED_FOR));
      if (yield* p.hasLeft(n)) {
        yield* Effect.logInfo("already left the queue", n);
        continue;
      }
      exit(p, summaries, trunk, n, "merged", sha, Option.none(), Option.none());
    }
    const flakes = yield* Flakes;
    for (const n of prs) {
      const note = yield* flakes.notes(n);
      comment(
        p,
        n,
        Option.match(note, {
          onSome: (note) => `Merged as ${sha}.\n\n${note}`,
          onNone: () => `Merged as ${sha}.`,
        }),
      );
    }
    const gh = yield* GitHub;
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
    yield* repoPart.commit(Option.none());
    const read = found.value;
    const failures: Array<readonly [string, LoopError]> = [];
    // When the tick runs next: a poll on, or at once for the failed PRs it left to read.
    let next = read.moreToRequeue ? now : now + poll;
    const visited = new Set<string>();
    const q = yield* QueueStore;
    for (;;) {
      const trunk = trunks(read).find((t) => !visited.has(t));
      if (trunk === undefined) break;
      visited.add(trunk);
      const p = new Pending(`${key}/${trunk}`, now);
      // A trunk that runs a job syncs its other entries, from the read that wrote their labels,
      // as the Rust's `sync_lane` does: the run's own entries are its run's.
      const running = Option.isSome(yield* q.run(trunk));
      const ran = yield* Effect.result(
        running ? syncRunning(repo, read, trunk, p) : tickLane(repo, read, trunk, p),
      );
      if (Result.isSuccess(ran)) {
        yield* p.commit(Option.none());
        // PRs left to let go: the tick goes on with them at once. Armed by the tick's end, after
        // it takes the wakeup it ran for, which one armed now would be taken with.
        if (ran.success) next = now;
      } else {
        failures.push([trunk, ran.failure]);
        // GitHub's limit holds every trunk: the ones not yet visited go on once it lifts, and
        // the limit commits with the tick's end, so no restart forgets it.
        if (ran.failure._tag === "GitHubRateLimited") {
          const until = DateTime.toEpochMillis(ran.failure.until);
          end.limitUntil(until);
          next = Math.max(now, until);
          break;
        }
      }
      // The lane may have let a retargeted PR go, for the next lane to take.
      read.lanes = yield* new Pending(key, now).allLanes;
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
): Effect.Effect<boolean, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const lane = laneFor(read, trunk);
    const [, more] = yield* syncLane(
      repo,
      read,
      trunk,
      lane,
      unitsInto(read, trunk),
      Lane.active(lane),
      p,
      true,
    );
    return more;
  });

/** Rust's `tick_lane`, up to the start of a job. Whether PRs are left to let go. */
const tickLane = (
  repo: RepoName,
  read: RepoRead,
  trunk: string,
  p: Pending,
): Effect.Effect<boolean, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    let us = unitsInto(read, trunk);
    const trunkSha = yield* laneTrunkSha(repo, read, trunk, us);
    let lane = laneFor(read, trunk);
    if (Option.isSome(lane.merging)) {
      const merge = lane.merging.value;
      const resumed = yield* resumeMerge(repo, read, trunk, lane, us, merge, p);
      if (resumed === "pending") return false;
      lane = yield* p.loadLane(trunk);
      if (resumed) us = us.filter((u) => u.number !== merge.number);
    }
    const [synced, more, aside] = yield* syncLane(repo, read, trunk, lane, us, [], p, true);
    lane = synced;
    if (Option.isSome(lane.batchBranch)) {
      return yield* new NotPorted({ feature: "batches", where: "a batch a restart cut short" });
    }
    const pickable = setAside(read, lane, aside);
    let next = Lane.active(pickable);
    if (next.length === 0) next = Lane.next(pickable, read.settings.batch_size);
    const number = next[0];
    if (number === undefined) {
      // The default branch's lane stays, empty, on the dashboard. Another goes once drained.
      if (trunk !== read.snap.defaultBranch && sameLane(lane, Lane.emptyLane)) p.deleteLane(trunk);
      return more;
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
    const agent = !(yield* (yield* Prep).takesAgentWork(number, top(unit).headRefOid));
    const started = (yield* metaNumber(META.runs)) + 1;
    p.setMeta(META.runs, String(started));
    const atBound = isFork(unit) ? yield* spendForkStart(p, number, read.settings.label) : false;
    const run: JobRun = {
      kind: "job",
      id: `${trunk}/${number}/${started}`,
      unit: unitRef(unit),
      settings: encodeSettings(read.settings),
      snap: {
        trunkSha,
        defaultBranch: read.snap.defaultBranch,
        mergeMethod: read.snap.mergeMethod,
        mergeMethods: read.snap.mergeMethods,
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
    return more;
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
    const review = yield* ReviewGate;
    const builders = yield* Builders;

    const candidates: Array<Lane.Candidate> = [];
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
        // syncs on. The ejection's own writes were buffered after its labels, so none is kept.
        const ejected = yield* Effect.result(
          eject(repo, p, summaries, trunk, settings, judged, why, "fork", true),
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
            dropFork(repo, p, settings, unit.number, pinned.drop, pinned.why),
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
      const draft = Option.filter(unitHold(unit), (h) => Hold.innermost(h).kind === "draft");
      let hold: Option.Option<Hold.Hold>;
      if (Option.isSome(gate)) hold = Option.some(gate.value.reason);
      else if (unit.base !== trunk) {
        hold = Option.some(noQueue(unit.base, read.snap.defaultBranch, settings));
      } else if (Option.isSome(draft)) hold = draft;
      else {
        hold = Lane.isActive(lane0, unit.number)
          ? Option.none()
          : yield* prep.hold(unit.number, t.headRefOid);
        if (Option.isNone(hold)) {
          const heads = unit.layers.map((pr) =>
            pr.number === t.number
              ? ([pr.number, t.headRefOid, t.unresolvedThreads] as const)
              : ([pr.number, pr.headRefOid, pr.unresolvedThreads] as const),
          );
          hold = yield* review.hold(unit.stacked, heads);
        }
        if (Option.isNone(hold)) hold = unitHold(unit);
        if (Option.isNone(hold) && isFork(unit)) {
          const trunkSha = yield* laneTrunkSha(repo, read, trunk, us0);
          const block = yield* forkBlock(repo, trunk, trunkSha, t);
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
              eject(repo, p, read.summaries, trunk, settings, judged, why, "fork", true),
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
      candidates.push({
        number: unit.number,
        priority: unit.layers.some((pr) => PullRequest.hasLabel(pr, labels.priority)),
        hold,
        summary: {
          ...summary,
          fixes: unit.layers.reduce((n, pr) => n + pr.fixCommits, 0),
          // No agent fixes a fork PR: its code could read the agent's key.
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
    const leaving = lane0.entries.filter(
      (e) => !running.includes(e.number) && !candidates.some((c) => c.number === e.number),
    );
    for (const e of leaving.slice(DEQUEUE_CHUNK)) candidates.push(stay(e));
    const more = leaving.length > DEQUEUE_CHUNK;

    const prsOf0 = new Map<PrNumber, Array<PrNumber>>(
      lane0.entries.map((e) => [e.number, Lane.prs(e)]),
    );
    for (const u of us) prsOf0.set(u.number, unitPrs(u));
    const prsOf = (n: PrNumber): Array<PrNumber> => prsOf0.get(n) ?? [n];
    const queued = new Set(candidates.flatMap((c) => prsOf(c.number)));
    const gettingReady = new Set(
      lane0.entries
        .filter((e) => e.state.kind === "held" && Hold.ofPrep(e.state.hold))
        .map((e) => e.number),
    );
    const billing = yield* Billing;
    const comments: Array<readonly [PrNumber, string]> = [];
    const [lane, changes] = Lane.sync(lane0, candidates);
    for (const change of changes) {
      let number: PrNumber;
      let kind: string;
      let message: string;
      let said: Option.Option<string>;
      switch (change.kind) {
        case "enqueued": {
          const unit = us.find((u) => u.number === change.number);
          const by = unit === undefined ? [] : authors(unit, read.summaries);
          yield* billing.queued(read.snap.private, by);
          number = change.number;
          kind = "enqueued";
          message = "added to the queue";
          said = Option.some(ENQUEUED);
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
          if (Option.isSome(gate) && Hold.equals(gate.value.reason, reason)) {
            said = Option.some(gate.value.comment);
          } else if (
            Hold.ofReview(reason) &&
            Hold.innermost(reason).kind !== "unresolved_threads" &&
            Hold.innermost(reason).kind !== "review_failed"
          ) {
            said = Option.none();
          } else if (Hold.ofPrep(reason)) {
            said = gettingReady.has(number) ? Option.none() : Option.some(GETTING_READY);
          } else {
            said = Option.some(onHold(reason));
          }
          break;
        }
        case "released": {
          number = change.number;
          kind = "released";
          message = "can merge again";
          said = Option.some("No longer on hold. Waiting in its place in the queue.");
          break;
        }
      }
      recordAll(p, prsOf(number), kind, message);
      if (Option.isSome(said)) {
        const i = comments.findIndex(([n]) => n === number);
        if (i >= 0) comments.splice(i, 1);
        comments.push([number, said.value]);
      }
    }
    // The layers that joined or left a stack that stays, which its own changes do not cover.
    const joinedComments: Array<readonly [ReadonlyArray<PrNumber>, string]> = [];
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
      if (joined.length > 0) {
        recordAll(p, joined, "enqueued", "added to the queue");
        // The stack's own comment covers its layers before; a layer new to it says it joined.
        const said = standing(e.state, gate);
        if (Option.isSome(said)) joinedComments.push([joined, said.value]);
      }
    }
    for (const [number, body] of comments) {
      for (const n of prsOf(number)) comment(p, n, body);
    }
    for (const [prs, body] of joinedComments) for (const n of prs) comment(p, n, body);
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
  outcome: PullRequest.MergeOutcome | { readonly kind: "screened"; readonly why: string },
  method: string,
  retried: boolean,
  p: Pending,
): Effect.Effect<Merging, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    switch (outcome.kind) {
      case "merged":
      case "screened":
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
        const second = yield* askMerge(repo, trunk, settings, lane, merge, again, p);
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
const mayMerge = (
  repo: RepoName,
  trunk: string,
  settings: RepoConfig.RepoSettings,
  lane: Lane.Lane,
  merge: Lane.PendingMerge,
  p: Pending,
): Effect.Effect<Option.Option<string>, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const gh = yield* GitHub;
    // What takes more than the PRs' read goes first: the read that says each is open, labeled and
    // on no hold, where it merges, and that a fork's pin stands is the last before the ask.
    // A stack's entry keeps its layers; a PR's keeps none.
    const entry = lane.entries.find((e) => e.number === merge.number);
    const stacked = (entry?.layers.length ?? 0) > 0;
    if (stacked) {
      const now = yield* gh.stackLayers(repo, merge.number);
      if (now.join() !== merge.prs.join()) return Option.some("its stack changed");
    }
    const first = yield* Effect.forEach(merge.prs, (n) => gh.pullRequest(repo, n));
    const firstTop = first.find((l) => l.number === merge.top);
    if (firstTop === undefined) return Option.some("its top is not among its PRs");
    const head = yield* prHead(repo, firstTop);
    if (head !== merge.head) return Option.some("its head moved");
    // The review gate, as the Rust's asks it before the merge.
    const reviewed = first.map(
      (l) => [l.number, l.number === merge.top ? head : l.headRefOid, l.unresolvedThreads] as const,
    );
    const review = yield* (yield* ReviewGate).hold(stacked, reviewed);
    if (Option.isSome(review))
      return Option.some(`a review holds it: ${Hold.display(review.value)}`);
    const layers = yield* Effect.forEach(merge.prs, (n) => gh.pullRequest(repo, n));
    for (const pr of layers) {
      if (!PullRequest.isOpen(pr)) return Option.some(`#${pr.number} is not open`);
      if (!PullRequest.hasLabel(pr, settings.label))
        return Option.some(`#${pr.number} is unlabeled`);
      if (Option.isSome(PullRequest.holdReason(pr))) return Option.some(`#${pr.number} is on hold`);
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

/** Every ask of a merge: `mayMerge`, then GitHub. */
const askMerge = (
  repo: RepoName,
  trunk: string,
  settings: RepoConfig.RepoSettings,
  lane: Lane.Lane,
  merge: Lane.PendingMerge,
  method: string,
  p: Pending,
): Effect.Effect<
  PullRequest.MergeOutcome | { readonly kind: "screened"; readonly why: string },
  LoopError,
  LoopEnv
> =>
  Effect.gen(function* () {
    const refused = yield* mayMerge(repo, trunk, settings, lane, merge, p);
    if (Option.isSome(refused)) return { kind: "screened", why: refused.value } as const;
    return yield* (yield* GitHub).merge(repo, merge.top, merge.head, method);
  });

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
): Effect.Effect<boolean | "pending", LoopError, LoopEnv> =>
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
      ? yield* askMerge(repo, trunk, read.settings, lane0, merge, method, p)
      : ({ kind: "screened", why: "the read shows it otherwise" } as const);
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
      );
      if (outcome.kind === "pending") {
        const run: ResumeRun = {
          kind: "resume",
          merge: encodeMerge(merge),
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
      // A stack can change while the job is down: each recorded layer is confirmed.
      const mergedPrs: Array<PrNumber> = [];
      let topSha: Option.Option<string> = Option.none();
      for (const n of merge.prs) {
        const current = yield* gh.pullRequest(repo, n);
        const prSha = yield* gh.mergedAs(repo, n, current.headRefOid);
        if (Option.isSome(prSha)) {
          if (n === merge.top) topSha = prSha;
          mergedPrs.push(n);
        }
      }
      if (Option.isSome(topSha)) {
        lane = Lane.remove({ ...lane, merging: Option.none() }, merge.number);
        yield* merged(repo, p, read.summaries, trunk, read.settings, mergedPrs, topSha.value);
        p.saveLane(trunk, lane);
        p.clearFailing(trunk, merge.number);
        return true;
      }
    }
    lane = { ...lane, merging: Option.none() };
    if (Option.isSome(sha)) {
      lane = Lane.remove(lane, merge.number);
      yield* merged(repo, p, read.summaries, trunk, read.settings, merge.prs, sha.value);
      p.clearFailing(trunk, merge.number);
    }
    p.saveLane(trunk, lane);
    return Option.isSome(sha);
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
    const c: Ctx = {
      repo,
      trunk,
      p,
      settings: decodeSettings(run.settings),
      run,
      job: decodeJob(run.job),
      lane: yield* p.loadLane(trunk),
    };
    // Rust's `run_job` counts the fixes its PRs used before anything else.
    if (!c.run.fixesCounted) {
      const gh = yield* GitHub;
      let used = 0;
      for (const l of c.run.unit.layers) used += yield* gh.fixesUsed(repo, l.number);
      c.job = { ...c.job, fixes: c.job.fixes + used };
      c.run = { ...c.run, fixesCounted: true };
    }
    const w = c.run.waiting;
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
          const at = Option.getOrElse(record.finishedAt, () => p.now);
          return yield* afterSandbox(c, record.result.value as JobResult, at);
        }
        if (p.now >= record.deadline) {
          return yield* new JobFailed({
            reason: w.started ? "the job timed out" : "the job could not start before its deadline",
            agentUnavailable: null,
          });
        }
        if (w.started) {
          p.arm(laneKey(trunk), record.deadline);
          return "continue" as const;
        }
        // Starting is a step of its own, after the decision committed. What waited is checked
        // again first: a PR that left meanwhile gets no job.
        const screened = yield* screen(c);
        if (Result.isFailure(screened)) return screened.failure;
        yield* (yield* Sandbox).start(record.spec as SandboxJob);
        p.jobStarted(w.id);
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
  c.run = { ...c.run, ...changes, job: encodeJob(c.job) };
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
): Effect.Effect<Result.Result<Unit, StepResult>, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const gh = yield* GitHub;
    const ended = (outcome: Outcome) =>
      Effect.map(finish(c, Option.some(now), outcome), (r) => Result.fail(r));
    // The merge whose intent is recorded may have landed, its answer lost: it is that merge, and
    // is never asked for again. GitHub may still show the PR open for a moment.
    const merge = Option.getOrUndefined(c.lane.merging);
    if (merge !== undefined) {
      const sha = yield* gh.mergedAs(c.repo, merge.top, merge.head);
      if (Option.isSome(sha)) return yield* ended({ kind: "merged", sha: sha.value });
    }
    if (!unitHasLabel(now, c.settings.label)) return yield* ended({ kind: "cancelled" });
    if (!now.layers.every(PullRequest.isOpen)) return yield* ended({ kind: "left" });
    // Rust's `reshaped`: a PR joined or left the stack since the job read it. A PR that was not
    // stacked when its job began and is a layer now restarts too, where the Rust's skipped it: the
    // tick reads its stack whole, a fork layer included.
    if (now.stacked && (yield* gh.stackLayers(c.repo, now.number)).join() !== unitPrs(now).join()) {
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

const iterate = (c: Ctx): Effect.Effect<StepResult, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const screened = yield* screen(c);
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
      case "Rerunning":
      case "Rechecking":
        return yield* new NotPorted({ feature: phaseFeature(phase.kind), where: "run_job" });
    }
  });

const phaseFeature = (kind: "Fixing" | "Rerunning" | "Rechecking"): string => {
  switch (kind) {
    case "Fixing":
      return "fixes";
    case "Rerunning":
      return "reruns";
    case "Rechecking":
      return "rechecks";
  }
};

/** Rust's `green_and_clean`: a PR that merges into `trunk` as it is, its checks passed. */
const greenAndClean = (
  repo: RepoName,
  trunk: string,
  pr: PullRequest.PullRequest,
): Effect.Effect<boolean, GitHubError, GitHub> =>
  Effect.gen(function* () {
    if (pr.conflicting) return false;
    const gh = yield* GitHub;
    const rules = yield* gh.branchRules(repo, trunk);
    if (rules.strict) return false;
    // With none required, an empty list of checks would pass: CI may not have started.
    const checks = yield* gh.checks(repo, pr.headRefOid);
    return checks.byName.size > 0 && Checks.verdict(checks, rules.checks)[0] === "Passed";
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
    return yield* greenAndClean(c.repo, c.trunk, pr);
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
      const block = yield* forkBlock(c.repo, c.trunk, trunk, top(now));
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
    for (const n of prs) comment(c.p, n, `Rebasing onto \`${c.trunk}\`.`);
    return yield* addJob(c, now, {
      task: "rebase",
      conflicts: c.run.agent ? "resolve" : "leave",
    });
  });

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
    const timeout = ms((yield* QueueConfig).jobTimeout);
    const id = `${c.run.id}/${c.run.jobs}`;
    const job: SandboxJob = {
      id,
      repo: c.repo.toString(),
      trunk: c.trunk,
      trunkSha: c.run.snap.trunkSha,
      settings: c.run.settings,
      number: now.number,
      base: now.base,
      stacked: now.stacked,
      layers: now.layers.map((pr) => ({
        number: pr.number,
        headRefName: pr.headRefName,
        headRefOid: pr.headRefOid,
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
    if (phase.kind !== "Rebasing") {
      return yield* new NotPorted({
        feature:
          phase.kind === "Fixing" || phase.kind === "Rerunning" || phase.kind === "Rechecking"
            ? phaseFeature(phase.kind)
            : "a sandbox result outside a rebase",
        where: "a sandbox result",
      });
    }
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
        // Flakes off: no rerun was refused, as none was asked for.
        reruns = checks.reruns;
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
    switch (state) {
      case "Passed":
        // Flakes off: no rerun to report as passed.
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
        const found = yield* readRepo(c.repo, sp, false);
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
    const held = yield* holdsBeforeMerge(c, now);
    if (Option.isSome(held)) return held.value;
    yield* carryClosingIssues(c, now);
    // Rust's `start_merge`: the intent is saved before GitHub is asked.
    c.lane = {
      ...c.lane,
      merging: Option.some({ number: now.number, prs: unitPrs(now), top: top(now).number, head }),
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
    const review = yield* (yield* ReviewGate).hold(now.stacked, reviewed);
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
    const screened = yield* preMerge(c);
    if (Result.isFailure(screened)) return screened.failure;
    const method = yield* mergeMethod(
      c.repo,
      c.trunk,
      c.run.snap.mergeMethod,
      c.run.snap.mergeMethods,
    );
    const asked = { ...merge, head: phase.head };
    const first = yield* askMerge(c.repo, c.trunk, c.settings, c.lane, asked, method, c.p);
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
const preMerge = (c: Ctx): Effect.Effect<Result.Result<Unit, StepResult>, LoopError, LoopEnv> =>
  Effect.gen(function* () {
    const screened = yield* screen(c);
    if (Result.isFailure(screened)) return screened;
    const now = screened.success;
    // The head moved since the intent, as the refs show it, not the PR, which lags: no merge of
    // what was not tested, and the job goes back to its rebase, as a head move does anywhere in
    // it. The Rust asked GitHub, which refused, and ejected the PR: this differs on purpose.
    const branch = yield* branchHeads(c.repo, now.layers);
    if (branch.join("\n") !== c.run.heads.join("\n")) {
      const behind = yield* forkBehind(c, now, branch);
      if (behind === "wait") {
        return Result.fail(save(c, { waiting: { kind: "poll" } }, c.p.now + ms(CHECKS_POLL)));
      }
      recordAll(c.p, unitPrs(now), "head-moved", "the PR branch was pushed to");
      c.lane = { ...c.lane, merging: Option.none() };
      c.p.saveLane(c.trunk, c.lane);
      c.run = { ...c.run, heads: yield* branchHeads(c.repo, now.layers) };
      return Result.fail(yield* step(c, Option.some(now), { kind: "HeadMoved" }));
    }
    const held = yield* holdsBeforeMerge(c, now);
    if (Option.isSome(held)) return Result.fail(held.value);
    return Result.succeed(now);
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
        return yield* step(c, Option.none(), { kind: "MergeRejected", reason: r });
      }
    }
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
        const phase = t.job.phase.kind;
        if (phase === "Fixing" || phase === "Rerunning" || phase === "Rechecking") {
          return yield* new NotPorted({
            feature: phaseFeature(phase),
            where: `run_job, after ${event.kind}`,
          });
        }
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
      p.finishJob(c.run.waiting.id, {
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
        lane = Lane.remove(lane, number);
        yield* merged(repo, p, summaries, trunk, settings, prs, outcome.sha);
        break;
      case "ejected": {
        if (Job.judgedChecks(outcome.reason)) yield* keepCheckListings(c, prs, outcome.heads);
        lane = Lane.eject(lane, number);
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
        for (const n of prs) p.clearLabelHead(n, settings.label);
        lane = Lane.remove(lane, number);
        for (const n of prs) {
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
        yield* commentLeft(repo, p, settings.label, prs, prs);
        break;
      }
      case "left": {
        lane = Lane.remove(lane, number);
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
        lane = Lane.remove(lane, number);
        yield* dropFork(repo, p, settings, number, outcome.drop, outcome.why);
        exit(p, summaries, trunk, number, "dequeued", outcome.why, Option.none(), Option.none());
        break;
    }
    p.saveLane(trunk, lane);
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
    let lane: Lane.Lane = { ...(yield* p.loadLane(trunk)), merging: Option.none() };
    if (answered.kind === "merged") {
      const summaries = new Map<PrNumber, Lane.PrSummary>();
      yield* entrySummaries(lane.entries, summaries);
      lane = Lane.remove(lane, merge.number);
      yield* merged(repo, p, summaries, trunk, settings, merge.prs, answered.sha);
      p.clearFailing(trunk, merge.number);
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
    if (run.kind === "resume") {
      // Its merge is asked for no more: it is polled again, until GitHub answers at
      // `MERGE_PENDING_FOR` that it has not landed. Then the run goes, the failure counts toward
      // the PR's ejection, and the lane's tick sees the merge through as Rust's `resume_merge`.
      // Any other failure, a 502 at the bound among them, keeps the intent.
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
      p.finishJob(run.waiting.id, {
        kind: "error",
        reason: describe(error),
        agentUnavailable: null,
      } satisfies JobResult);
    }
    const number = run.unit.number;
    // A merge GitHub has pending is seen through by its uuid, never asked for again, until GitHub
    // answers at `MERGE_PENDING_FOR` that it has not landed: then its intent goes, and the job
    // fails as any other.
    const lane = yield* p.loadLane(trunk);
    const merge = Option.getOrUndefined(lane.merging);
    if (
      run.waiting.kind === "mergeStatus" &&
      merge !== undefined &&
      error._tag === "MergeTimedOut"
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
    // A fork's job that failed by what its author can cause runs again at the next poll: what it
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
    if (p.now - since < ms(JOB_ERRORS_FOR)) {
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
