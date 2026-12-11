// `loop_tests/getting_ready.rs`: getting a PR ready off the lane. Every test needs prep, which
// this slice leaves off.
import { describe } from "@effect/vitest";
import { todo } from "../../support/conformance.ts";

describe("getting_ready", () => {
  todo("aConflictTheLaneFindsIsRebasedOffItThenMerges", "prep");
  todo("aConflictGithubShowsIsRebasedBeforeTheLaneSeesIt", "prep");
  todo("aBranchThatMergedTheTrunkInIsMergedAgainWithNoAgentAndNoForce", "prep");
  todo("aRepoThatMergesByRebasingGetsARebase", "prep");
  todo("aRebaseThatRunsOutOfTimeMergesTheTrunkInInstead", "prep");
  todo("aRebaseThatRunsOutOfTimeWhereItCannotMergeRunsAgainNotEjected", "prep");
  todo("aRebaseWhoseAgentRunsOutOfTimeRunsAgainNotEjected", "prep");
  todo("aRebaseTheProviderWillNotRunHoldsThePrAndRunsAgainUncounted", "prep");
  todo("aLayerOverARebasedOneIsRebasedToo", "prep");
  todo("aLayerOverAMergedOneMayMergeToo", "prep");
  todo("aFailedCheckIsFixedOffTheLaneThenMerges", "prep");
  todo("aFailedCheckOnAPrBehindTheTrunkRebasesItFirstWithNoFix", "prep");
  todo("aFlakyJobRunsAgainOffTheLaneAndMergesWithNoFix", "prep");
  todo("aJobThatFailsAgainWithoutAModelKeyEjectsWithNoAgent", "prep");
  todo("aFailureTheLaneFindsIsFixedOffItThenMerges", "prep");
  todo("aFixWhoseAgentRunsOutOfTimeRunsAgainNotEjected", "prep");
  todo("aReviewSFindingsGoBackToTheAuthorAndAreNeverFixed", "prep");
  todo("aJobThatFailsLeavesThePrToTheLane", "prep");
  todo("aPrThatLeftBeforeItsJobStartsGetsNoAgent", "prep");
  todo("aPrThatLeavesWhileItsCheckFixRunsGetsNoPush", "prep");
  todo("aPrThatLeavesWhileItsCheckFixWaitsForTheCacheGetsNoPush", "prep");
  todo("aPrThatLeavesWhileItsRebaseRunsGetsNoPush", "prep");
  todo("aPushWhileARebaseWaitsForASlotDropsItBeforeItsSandbox", "prep");
  todo("aJobWaitsForTheCacheButTheAgentDoesNotHoldIt", "prep");
  todo("jobsOnTwoPrsRunAtOnceOnOneCache", "prep");
  todo("aStackSLowerLayerIsFixedOffTheLaneAndTheLayerAboveGoesOntoIt", "prep");
  todo("aPushToTheLayerAboveWhileAFixRunsStopsItsPush", "prep");
  todo("aRestackThatFailsAfterTheFixLeavesTheStackToTheLane", "prep");
  todo("onlyTheLayerWhoseConflictTheAgentResolvedLosesItsApproval", "prep");
  todo("aCleanRebaseKeepsEveryLayersApproval", "prep");
  todo("aPrPushedToDuringTheReviewGetsNoOutOfDateReview", "prep");
  todo("aPushWhileAReviewWaitsOrRunsDropsItForTheNewHead", "prep");
  todo("aReviewThatReachesALimitFailsOnceAndItsNextHeadDoesNotRunAgain", "prep");
  todo("theNextReviewSaysWhatBecameOfWhatTheLastSentBack", "prep");
  todo("aReviewThatClearsEverythingResolvesAndDismissesWhatItFoundFixed", "prep");
  todo("aReviewThatAsksAHumanCommentsAndDismissesWhatItSentBack", "prep");
});
