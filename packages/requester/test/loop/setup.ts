// Every test of the loop in this project runs its jobs through the requester's adapter, but those
// whose Rust behaviour the runner changes on purpose, each skipped here with why.
import { beforeEach } from "vitest";
import { jobsThrough } from "../../../queue/test/support/Run.ts";
import { scriptedJobs } from "./scriptedRunner.ts";

jobsThrough.current = scriptedJobs;

/**
 * An author's push before the job read the PR: the Rust's job fetched the pushed head, failed on
 * it and ejected the PR at it. The runner reads the PR first and runs nothing on a head other than
 * the one it was asked for: the job's head moved, and the queue goes on with the new head. Unlike
 * the Rust, on purpose: a PR is never ejected for a head no job judged.
 */
const PUSHED_BEFORE_THE_READ =
  "the runner runs nothing on a head other than the one it was asked for: head moved, not ejected";

/**
 * A job's deadline as the queue's own `jobTimeout` sets it, 40 minutes: through the adapter, the
 * queue waits as long as the runner may take over a request (`JOB_WAIT_MS`), so these tests'
 * deadlines come later than they script. Their deadline paths run in the queue's own suite.
 */
const THE_RUNNERS_DEADLINE =
  "the queue waits the runner's allowance for a request, not its own 40-minute job timeout";

/**
 * The script's own sandbox answering "not yet": the adapter answers that from the runner's
 * states, which `accepting.test.ts` holds through the loop.
 */
const THE_SCRIPTS_NOT_YET = "the adapter says not yet from the runner's states, not the script's";

/**
 * The script's own sandbox answering a job at its start, with its result: through the adapter, only
 * a job that asks the runner for nothing is answered so, which the adapter's own tests hold.
 */
const THE_SCRIPTS_ANSWER_AT_ONCE =
  "the adapter answers a job at its start only when it asks the runner for nothing";

/**
 * The script's own result for a job, as a test makes it: through the adapter, a job's result is
 * what the runner delivers, which the adapter's own tests hold.
 */
const THE_SCRIPTS_RESULT = "through the adapter, a job's result is the runner's, not the script's";

/**
 * The script's own sandbox refusing a stop, then taking it: through the adapter, a stop is taken
 * only once the runner says the job stopped, and a job the script lost never says so. The
 * adapter's own tests hold when a stop is taken.
 */
const THE_SCRIPTS_STOP =
  "through the adapter, a stop is taken only once the runner says the job stopped, which a lost job never does";

/**
 * The script's job publishing at its end, and ending as its stop is taken: these tests of a push
 * while the lane's job runs need both, which the queue's own sandbox models. The runner here
 * publishes the script's work as the job starts; through the adapter, what may be stopped is the
 * runner's state, which the adapter's own tests hold (`adapter.test.ts`, `stackRun.test.ts`).
 */
const THE_SCRIPTS_PUBLISH_AT_END =
  "the script's publish at a job's end and its stop that ends it are the queue's sandbox's";

const DIFFER = new Map([
  ["aPushToldStopsARunningJobAndFreesItsSlot", THE_SCRIPTS_PUBLISH_AT_END],
  ["aWebhookForAHeadGithubDoesNotShowLeavesTheJobRunning", THE_SCRIPTS_PUBLISH_AT_END],
  ["aTickThatSeesAPushedHeadStopsTheJobOnTheOldOne", THE_SCRIPTS_PUBLISH_AT_END],
  ["aWebhookBeforeGithubShowsThePushStopsTheJobOnALaterTick", THE_SCRIPTS_PUBLISH_AT_END],
  [
    "to one layer of a stack stops the stack's run, which starts over at once",
    THE_SCRIPTS_PUBLISH_AT_END,
  ],
  ["told twice stops it once", THE_SCRIPTS_PUBLISH_AT_END],
  [
    "a fix that published while its stop is asked is kept, the unit not started over",
    THE_SCRIPTS_PUBLISH_AT_END,
  ],
  [
    "on a sandbox that says nothing of what may be stopped stops nothing: it runs to its end",
    THE_SCRIPTS_PUBLISH_AT_END,
  ],
  ["a stack's result told as its stop is taken stands, and is taken", THE_SCRIPTS_PUBLISH_AT_END],
  [
    "at its deadline while stopping, a result that came as it read stands, and is taken",
    THE_SCRIPTS_PUBLISH_AT_END,
  ],
  [
    "at its deadline while stopping, more time given as it read stands: it is not ended then",
    THE_SCRIPTS_PUBLISH_AT_END,
  ],
  [
    "a failure on the old head while its stop is asked starts the unit over, not ejected",
    THE_SCRIPTS_PUBLISH_AT_END,
  ],
  [
    "a result that published while its stop is asked is kept, the unit not started over",
    THE_SCRIPTS_PUBLISH_AT_END,
  ],
  [
    "the stop's own end, come while the stop is still asked, starts the unit over",
    THE_SCRIPTS_PUBLISH_AT_END,
  ],
  [
    "its PR closed, its branch deleted, as its stop is taken: it leaves as closed, at once",
    THE_SCRIPTS_PUBLISH_AT_END,
  ],
  [
    "whose stopped job's end never comes starts over at its deadline, not failed",
    THE_SCRIPTS_PUBLISH_AT_END,
  ],
  [
    "told of a push its branch no longer shows, pushed back, leaves it running",
    THE_SCRIPTS_PUBLISH_AT_END,
  ],
  ["told of the head it runs on leaves it running", THE_SCRIPTS_PUBLISH_AT_END],
  [
    "as it ends: its result first, its publish refused, the unit starts over unstopped",
    THE_SCRIPTS_PUBLISH_AT_END,
  ],
  ["to a PR behind it in the lane stops nothing", THE_SCRIPTS_PUBLISH_AT_END],
  [
    "whose stop the sandbox refuses is asked again each poll until it takes it",
    THE_SCRIPTS_PUBLISH_AT_END,
  ],
  [
    "the object restarting between the push and its stop: decided again, stopped once",
    THE_SCRIPTS_PUBLISH_AT_END,
  ],
  ["keeps the stopped run's count, as the Rust's: nothing taken back", THE_SCRIPTS_PUBLISH_AT_END],

  ["a job not yet taken waits while the gate holds, and is not asked again", THE_SCRIPTS_NOT_YET],
  [
    "a PR the sync ejected has its not-yet-taken job dropped, and nothing started",
    THE_SCRIPTS_NOT_YET,
  ],
  ["is kept on the heads its result names", THE_SCRIPTS_RESULT],
  ["is kept on the heads its error names", THE_SCRIPTS_RESULT],
  ["aRebaseFailureAfterAPushRecordsTheBranchDespiteALaggingPr", PUSHED_BEFORE_THE_READ],
  ["initialRebaseExitHeadRegression", PUSHED_BEFORE_THE_READ],
  ["aJobThatCouldNotStartBeforeItsDeadlineNeverStarts", THE_RUNNERS_DEADLINE],
  ["aJobThatPassesItsDeadlineOnAPrivateRepoCountsAsTheRusts", THE_RUNNERS_DEADLINE],
  ["aJobThatPassesItsDeadlineOnAPublicRepoCountsAsTheRusts", THE_RUNNERS_DEADLINE],
  ["aLateResultOfATimedOutJobIsRefused", THE_RUNNERS_DEADLINE],
  ["theRunRetiringAtItsJobsDeadlineFinishesTheJob", THE_RUNNERS_DEADLINE],
  ["is never given less: a shorter extension keeps its deadline", THE_RUNNERS_DEADLINE],
  ["an extension committed before a timeout's commit keeps the job running", THE_RUNNERS_DEADLINE],
  [
    "an extended job reporting before the stale timeout commits keeps its run",
    THE_RUNNERS_DEADLINE,
  ],
  ["is asked again by the same id at the next poll, and its run goes on", THE_SCRIPTS_NOT_YET],
  ["never taken by its deadline fails as a job that could not start", THE_SCRIPTS_NOT_YET],
  ["ejects its PR there, never asking a second job for another deadline", THE_SCRIPTS_NOT_YET],
  ["past its deadline is stopped, and leaves the PR to the lane, saying why", THE_RUNNERS_DEADLINE],
  ["its sandbox has yet to take is asked again by its id, and runs once", THE_SCRIPTS_NOT_YET],
  [
    "is dropped by its id, its run asked to stop: retargeted onto a branch with no queue",
    THE_SCRIPTS_NOT_YET,
  ],
  ["is dropped by its id, its run asked to stop: a stack given a layer above", THE_SCRIPTS_NOT_YET],
  [
    "is dropped by its id, its run asked to stop: a PR alone made the one layer of a stack",
    THE_SCRIPTS_NOT_YET,
  ],
  [
    "starts no job the sandbox has yet to take while GitHub refuses its labels",
    THE_SCRIPTS_NOT_YET,
  ],
  [
    "answered at its start is taken at once, and the tick goes on at once",
    THE_SCRIPTS_ANSWER_AT_ONCE,
  ],
  [
    "is to the millisecond: a job lost is not taken for lost a millisecond before",
    THE_RUNNERS_DEADLINE,
  ],
  ["passed before the sandbox took the job says it could not start", THE_SCRIPTS_NOT_YET],
  [
    "is asked again to stop until the sandbox takes it, and its PR gets no job meanwhile",
    THE_SCRIPTS_STOP,
  ],
  ["keeps a deadline extended after the tick read the job", THE_SCRIPTS_STOP],
  [
    "a run given more time after its job gave way to the stop holds the PR to then",
    THE_SCRIPTS_STOP,
  ],
  [
    "a stop's row past its deadline, given more time while its stop is asked, holds on",
    THE_SCRIPTS_STOP,
  ],
]);

beforeEach((ctx) => {
  const why = DIFFER.get(ctx.task.name);
  if (why !== undefined) ctx.skip(why);
});
