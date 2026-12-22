// The tests of `crates/mergepatrol/src/queue/loop_tests.rs` this slice does not port yet, in the
// Rust's order, each with the feature it needs. The next slice ports a test's body from the Rust
// into `loopTests.test.ts` and drops it here.
import { describe } from "@effect/vitest";
import { todo } from "../support/conformance.ts";

// Not declared here: the Rust's tests of its in-process job slots and its local git cache. Each
// job runs in its own container, under a lease the runner takes as it accepts the job, and reads
// the PR's head then (`packages/sandbox`): `onlyTheSandboxTakesAJobSlot`,
// `aJobWhosePrMovedWhileItWaitedForASlotNeverStarts` and `aPushToldDropsAJobWaitingForASlot` are
// held there. `aMergedPrLeavesNoRefsInTheCache` has no local clone to hold refs.
//
// Nor the Rust's tests of the review as the queue's first gate: they run over this run with the
// real gate, which the review package holds, in its `loopReviews.test.ts`.

describe("loop_tests", () => {
  todo("aSuspectOfAFailedBatchIsRebased", "batches");
  todo("aMergeClosesTheIssuesThePrsCommitsClose", "batches");
  // Its first half, a single PR, is ported in `loopTests.test.ts` under the Rust test's name.
  todo("aBatchMergesWithAMethodTheTrunksRulesetAllows", "batches");
  todo("aBatchWhoseMergeMethodWasTurnedOffMergesWithOneStillAllowed", "batches");
  todo("aTickKeepsWhatTheStatusTellsBeforeAPrIsQueued", "repo status");
  todo("aBatchWhoseChecksNeverFinishCountsAsFailed", "batches");
  todo("aBatchWhoseRequiredCheckNeverReportsFailsOnceCiIsDone", "batches");
  todo("aBatchWhoseChecksStartAgainAsItsMergeIsAskedForWaitsForThem", "batches");
  todo("aBatchPrRunsItsChecksWithTheLabelsItsPrsCarry", "batches");
  todo("greenPrsAreTestedTogetherAndMergedWithoutARebase", "batches");
  todo("aFailedBatchIsBisectedToThePrThatBrokeIt", "batches");
  todo("aPrWhoseOwnChecksHaveNotPassedRunsAlone", "batches");
  todo("aBatchStopsAtTheFirstConflict", "batches");
  todo("theTrunkMovingWhileABatchIsTestedBuildsItAgain", "batches");
  todo("aLabelLeavingAPrWhileItsBatchIsTestedBuildsItAgain", "batches");
  todo("aLabelLeavingAPrWhileItsBatchMergesStopsTheRest", "batches");
  todo("aMergeThatLeavesAnotherTreeStopsTheBatch", "batches");
  todo("aRejectedMergeEjectsThatPrAndStopsTheBatch", "batches");
  todo("aBatchCutShortByARestartIsBuiltAgain", "batches");
  todo("aBatchCutShortByARestartPicksUpWhereItWas", "batches");
  todo("aBatchWhosePollFailsPicksUpWhereItWas", "batches");
  todo("aBatchWhosePollKeepsFailingStops", "batches");
  todo("aBatchMergeThatLandsDuringARestartIsSeenThrough", "batches");
  todo("aBatchWhoseTrunkMovedDuringARestartIsBuiltAgain", "batches");
  todo("aGreenStackIsTestedInABatchAndMergedAtOnce", "batches");
  todo("aStackThatBreaksABatchIsOneSuspectAndIsEjectedWhole", "batches");
  todo("aBatchWithAStackPicksUpWhereItWasAfterARestart", "batches");
  todo("aForkPrIsNeverTestedInABatch", "batches");
  todo("prsIntoAnotherBranchAreTestedTogether", "batches");
  todo("whileAPrWaitsForChecksTheOtherLanesSyncButNotOneARestartCutShort", "batches");
});
