# Mutation pass

53 mutants over `packages/discovery/src`, `packages/workspace/src/Discovered.ts` and
`packages/github/src/installations/Installations.ts`, each applied by hand-written find and
replace, the covering suites run (the discovery model at 60 seeds × 400 steps while mutating),
then reverted. The first pass left 9 alive and 2 that did not apply (the source had been
reformatted); a test was added for each survivor but one, below. Final: 50 killed, 1 equivalent
(the 2 that did not apply were fixed and killed).

| Mutant                    | File          | Killed by                                                                 |
| ------------------------- | ------------- | ------------------------------------------------------------------------- |
| backoff-max               | drain         | aFailingInstallationWaitsItsTurnAndStarvesNone                            |
| failed-ratelimit-not-stop | drain         | aRateLimitEndsTheRunAndTheAskKeepsItsPlace, model                         |
| failed-budget-not-stop    | drain         | aRunSpendsAtMostItsBudgetsAndLeavesTheRest, model                         |
| failed-tries-zero         | drain         | aReadThatKeepsFailingWaitsLongerEachTime (added)                          |
| gone-not-forgotten        | drain         | anInstallationIsForgottenWhenGithubSaysItDoesNotExist, model              |
| forget-once               | drain         | aGoneInstallationIsForgottenPastOneCallsRows (added)                      |
| forget-room-short         | drain         | aGoneInstallationIsForgottenPastOneCallsRows (added)                      |
| suspended-read-as-live    | drain         | noOtherAnswerForgetsAnInstallation, model                                 |
| config-always             | drain         | everyRepositoryOfTheListingIsARowWithItsVisibility, model                 |
| owner-any                 | drain         | aPublicRepositoryOfAnotherInstallationIsNotWrittenUnderTheOneAsked, model |
| missing-node-written      | drain         | aRepositoryGitHubCannotShowByItsNodeAsksForTheInstallation (added)        |
| repo-ratelimit-escalates  | drain         | aRateLimitOnARepositorysReadEndsTheRunAndKeepsTheAsk (added)              |
| wrote-always-written      | drain         | aRepositoryDeletedAndMadeAgainUnderItsNameIsANewRow                       |
| hold-ignored              | drain         | aRunHeldByAnotherDoesNothingAndAHoldThatEndedIsTaken                      |
| due-room-short            | drain         | aRunCallsDueOnlyWithRoomForAUnitAfterIt (added)                           |
| unit-room-short           | drain         | aRunSpendsAtMostItsBudgetsAndLeavesTheRest                                |
| skip-covered-not          | drain         | anAskAgainInFlightIsServedByTheNextRunNotThisOne (added)                  |
| empty-says-more           | drain         | aRunSpendsAtMostItsBudgetsAndLeavesTheRest                                |
| stop-not-budget           | drain         | noOtherAnswerForgetsAnInstallation                                        |
| no-release                | drain         | three drain examples                                                      |
| no-github-limit           | drain         | model, noOtherAnswerForgetsAnInstallation                                 |
| hold-zero                 | drain         | aSecondRunAtTheSameMomentFindsTheFirstHolding (added)                     |
| d1calls-no-limit          | drain         | model, aRunSpendsAtMostItsBudgetsAndLeavesTheRest                         |
| scan-no-known             | scan          | aScanAsksForEveryKnownInstallationSoOneGoneIsFound, model                 |
| scan-skip-page            | scan          | aScanAsksForEveryListedInstallationAPageAtATimeAndKeepsItsPlace           |
| scan-ratelimit-fails      | scan          | same                                                                      |
| scan-one-page             | scan          | same                                                                      |
| scan-no-limit             | scan          | aScanStopsAtItsBudgetAndFailsTypedOnAnotherFailure, model                 |
| ask-all-installation      | ask           | theWebhooksAsksAreKeptAsASet                                              |
| ask-first-chunk           | ask           | theWebhooksAsksAreKeptAsASet                                              |
| ask-no-bump               | Discovered    | askingTwiceIsAskingOnceWithANewGeneration                                 |
| settle-any-gen            | Discovered    | anAskInFlightOutlivesTheReadThatTookIt                                    |
| settle-not-due            | Discovered    | anAskInFlightOutlivesTheReadThatTookIt                                    |
| listing-no-retire         | Discovered    | aListingIsWhatTheInstallationHasExactly                                   |
| listing-no-transfer       | Discovered    | aTransferRetiresTheOtherInstallationsRowAndATransferBackRevivesIt         |
| listing-no-placeholder    | Discovered    | renamesAmongTheListedSwapsAndChainsToo                                    |
| listing-no-revive         | Discovered    | aTransferRetires...RevivesIt                                              |
| repo-holder-self          | Discovered    | aRepositorysReadOfANameAnotherHoldsWritesNothingAndAsksTheInstallation    |
| repo-no-escalate-insert   | Discovered    | same                                                                      |
| hold-strict               | Discovered    | oneRunHoldsUntilItLetsGoOrItsTimeEnds                                     |
| known-no-secrets          | Discovered    | theScanAsksAPageAtATimeThenEveryKnownInstallation                         |
| due-by-key                | Discovered    | dueAsksComeByWhenTheyWereDueAndAnInstallationCarriesItsRepositories       |
| retry-no-try              | Discovered    | aFailedReadWaitsUntilItsTimeAndCountsATry                                 |
| retry-not-later           | Discovered    | aFailedReadWaitsUntilItsTimeAndCountsATry                                 |
| covered-not-due           | Discovered    | **equivalent**, below                                                     |
| gh-total-change-ok        | Installations | aListingThatIsNotWholeFails                                               |
| gh-dup-ok                 | Installations | aListingThatIsNotWholeFails                                               |
| gh-any-failure-gone       | Installations | anInstallationIsNoneOnlyOnA404AsTheApp                                    |
| gh-node-id-unchecked      | Installations | aNodeThatAnswersForAnotherRepositoryOrAShortListFails                     |
| gh-full-page-last         | Installations | aFullPageIsNotTheLastAndARowWithoutItsAccountFails                        |
| gh-short-page-ok          | Installations | aListingThatIsNotWholeFails (request count added)                         |

## `covered-not-due`: an installation's unit carries its repositories' asks whether due or not

`Discovered.due`, the second statement: `AND due_at <= ${now}` dropped from the covered asks.

To differ, an installation's ask must be due while an ask of one of its repositories is not. A
repository's ask is never put later on its own: its read either writes and settles it, asks for
the installation instead (`escalate`), or stops the run leaving it as it was (a rate limit, a
spent budget). The only statement that moves an ask's `due_at` later is `retry`, and the drain
calls it only with an installation's unit: the installation's ask and the repository asks it
carried, all to the same `until`. `settle` moves asks to `now`, never later. A new ask of either
key is due at once. So whenever the installation's ask is due, every ask of its repositories is
too, and the two statements take the same rows. Were it ever not so, carrying a repository's ask
early is harmless: the installation's read answers it, which is what an installation's read is.
