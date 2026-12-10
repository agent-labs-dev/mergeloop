# Mutation passes

## Round three

34 mutants: the third review's nine survivors and `R-keys-zero-installation` (withdrawn as
equivalent, below), as they read on this code, and 24 of the author's on round three's code
(the streak, the sighting, the first run's App, the rotation and backoff of a read again, a
refusal as its unit's try). The covering suites ran per mutant (the discovery model at 30 seeds
× 400 steps). The first run left 2 alive, each a missing test, each now killed. Final: **34
killed, 0 equivalent**.

Withdrawn from round two: `R-keys-zero-installation` is **not** equivalent. An `UPDATE` that
matches no rows commits the rest of its batch without the `CHECK (installation > 0)` firing, so
an ask of installation 0 handed to `writeInstallation`'s kept asks, or to `settle`, would pass.
Both now refuse it in TypeScript (`keys`, `settling`), killed by
`anAskOfInstallationZeroIsRefusedWhereverItIsGiven` (`R-keys-zero`, `R-settling-zero`).

| Mutant                       | Where                 | Killed by                                                                                     |
| ---------------------------- | --------------------- | --------------------------------------------------------------------------------------------- |
| M11-markGone-no-max          | Discovered `markGone` | aClockThatGoesBackDoesNotShortenTheStreak                                                     |
| M16-forget-ask-no-may        | Discovered `forget`   | forgettingWhatMayNotBeForgottenKeepsItsAsk (fixed test)                                       |
| M19-askLast-le-grace         | Discovered `askLast`  | theScanDoesNotAskForAnInstallationWhoseStreakHasRunItsGrace                                   |
| M24-confirm-bad-name-kept    | drain `confirmGone`   | aLackingRowWithANameNoRepositoryCouldHaveIsRetired                                            |
| M31-confirm-ignores-stopping | drain                 | aRateLimitWhileConfirmingStopsTheRun                                                          |
| M34-repo-stopping-escalates  | drain                 | aRateLimitOnARepositorysSecondTryStops                                                        |
| M36-covered-at-least-one     | drain                 | aRunCarryingNoRepositoryAsksIsAllowed                                                         |
| M44-node-index-gt            | Installations         | aNullNodeWithNoErrorIsUnknownAndAnErrorPastTheChunkFailsIt                                    |
| M45-null-node-missing        | Installations         | aNullNodeWithNoErrorIsUnknown…, aNodeGitHubWillNotResolveKeepsItsConfig                       |
| R-keys-zero                  | Discovered `keys`     | anAskOfInstallationZeroIsRefusedWhereverItIsGiven                                             |
| R-settling-zero              | Discovered `settling` | anAskOfInstallationZeroIsRefusedWhereverItIsGiven                                             |
| W-gap-ignored                | Discovered `markGone` | aStreakWithAGapOrOfAnotherAppStartsAgain, model                                               |
| W-app-ignored                | Discovered `markGone` | aStreakWithAGapOrOfAnotherAppStartsAgain                                                      |
| W-forgettable-any-app        | Discovered            | aStreakOfOneAppForgetsNothingForAnother (added)                                               |
| W-no-revive                  | Discovered `sawAlive` | aTooLargeInstallationsRowsComeBackWhenItIsSeenAlive, model                                    |
| W-revive-twice               | Discovered `sawAlive` | aSightingEndsTheStreakAndBringsBackWhatThe404Retired                                          |
| W-alive-keeps-gone           | Discovered `sawAlive` | anInstallationSeenAliveIsNotGoneThoughItsListingFails, model                                  |
| W-retired-unremembered       | Discovered `markGone` | aSightingEndsTheStreak…, aTooLarge…                                                           |
| W-own-settled-when-may       | Discovered `markGone` | goneIsRetiredAtOnceAndForgottenOnlyAfterAStreakThroughTheGrace                                |
| W-recheck-hourly             | Discovered `markGone` | aGoneInstallationIsReadAgainLessOftenAsItsStreakAges                                          |
| W-forget-any-gen             | Discovered `forget`   | forgettingKeepsAnAskAskedAgainWhileItRead                                                     |
| W-unclaimed-as-held          | Discovered `hold`     | oneRunHoldsUntilItLetsGoOrItsTimeEnds, first-run tests                                        |
| W-release-keeps-holder       | Discovered `release`  | releaseClearsTheHolder                                                                        |
| W-kept-no-try                | Discovered keeping    | aListingThatCannotConfirmBacksOffRotatesAndSettlesWhatItWrote, model                          |
| W-known-no-states            | Discovered `known`    | theWorkspacesKnownInstallationsAreWhatItKeepsAnythingOf                                       |
| D-confirm-skipped            | drain `confirmApp`    | aFirstRunWhoseAppListsNoKnownInstallationDoesNothing                                          |
| D-confirm-any-page           | drain `confirmApp`    | aFirstRunWhoseAppListsNoKnownInstallationDoesNothing                                          |
| D-no-rotation                | drain                 | aListingThatCannotConfirmBacksOffRotatesAndSettlesWhatItWrote                                 |
| D-progress-ignored           | drain                 | the same, model (unconfirmable probe)                                                         |
| D-never-tried                | drain                 | the same, model                                                                               |
| D-answered-unsettled         | drain                 | the same                                                                                      |
| D-refusal-ends-run           | drain `own`           | aListingThatShowsANameTwice… (store refusal test), aWriteTheStoreRefusesIsItsUnitsTry…, model |
| D-suspension-unwritten       | drain                 | aSuspendedInstallationsRepositoriesStayButAreOff path, model (convergence)                    |
| G-dup-name-ok                | Installations         | aListingThatShowsANameTwiceFails                                                              |

## Round two

65 mutants over `packages/discovery/src`, `packages/workspace/src/Discovered.ts`,
`packages/workspace/src/Workspaces.ts` (`isOn`, `reposOn`) and
`packages/github/src/installations/Installations.ts`: the second review's 13 surviving mutants
and its tenant predicates, as they read on this code, and 46 of the author's. Each was applied by
find and replace, the covering suites run (the discovery model at 40 seeds × 400 steps), then
reverted. The first run left 16 alive: 12 were missing tests, and each now has one; one, the
covered query's tenant predicate, was equivalent only because a second filter in TypeScript hid
it, and is now a checked invariant that fails loudly (`due`). Final: **61 killed, 4 equivalent**,
below.

Withdrawn from round one: `covered-not-due` is **not** equivalent. A repository's ask made while a
drain runs is due after the drain's time, and its installation's ask is not. Killed by
`aRepositorysAskNotYetDueIsNotCarried` (workspace).

| Mutant                         | Where                   | Killed by                                                              |
| ------------------------------ | ----------------------- | ---------------------------------------------------------------------- |
| R-failed-tries-zero            | drain `failed`          | aFailingInstallationWaitsItsTurnAndHoldsBackNone                       |
| R-repo-budget-escalates        | drain `serveRepository` | aBudgetSpentOnARepositorysReadIsATry                                   |
| R-repo-owner-err-retries       | drain                   | aRepositoryReadFailingTwiceAsksForItsInstallation                      |
| R-repo-cfg-err-retries         | drain                   | aRepositoryReadFailingTwiceAsksForItsInstallation                      |
| R-held-reports-more            | drain                   | aRunHeldByAnotherDoesNothingAndAHoldThatEndedIsTaken                   |
| R-settled-due-now              | Discovered settling     | anAskInFlightOutlivesTheReadThatTookItAndWaitsForTheNextRun            |
| R-scan-last-not-reset          | Discovered `askLast`    | the scan tests                                                         |
| R-keys-zero-installation       | Discovered `keys`       | **equivalent**                                                         |
| R-workspace-always-update      | Discovered              | anAccountWrittenAgainUnchangedKeepsItsTime                             |
| R-listing-dup-name             | Discovered              | aListingIsRefusedTypedWhenItCannotBeGitHubs                            |
| R-listing-private-ne           | Discovered              | aRowWithoutVisibilityGetsIt                                            |
| R-repo-private-ne              | Discovered              | aRowWithoutVisibilityGetsIt                                            |
| R-covered-not-due              | Discovered `due`        | aRepositorysAskNotYetDueIsNotCarried                                   |
| TP2-listing-transfer-not-mine  | Discovered              | **equivalent**                                                         |
| TP3-placeholder-mine           | Discovered              | **equivalent**                                                         |
| TP4-taken-installation         | Discovered              | aRepositorysReadOfANameAnotherHoldsWritesNothingAndAsksTheInstallation |
| TP5-repo-transfer-not-inst     | Discovered              | **equivalent**                                                         |
| TP6-covered-any-installation   | Discovered `due`        | dueAsksComeByWhenTheyWereDueAndAnInstallationCarriesItsOwnRepositories |
| TP9-retry-any-installation     | Discovered `retry`      | aFailedReadWaitsUntilItsTimeAndCountsATryOfItsOwnAskAlone              |
| W-guard-always-held            | Discovered guard        | aRunThatLostItsHoldWritesNothing, model                                |
| W-hold-any-app                 | Discovered `hold`       | anotherAppHoldsNothing, model                                          |
| W-hold-strict                  | Discovered `hold`       | oneRunHoldsUntilItLetsGoOrItsTimeEnds                                  |
| W-forgettable-at-once          | Discovered              | goneIsRetiredAtOnceAndForgottenOnlyAfterTwoAnswersAGraceApart, model   |
| W-sighting-keeps-gone          | Discovered              | aSightingBetweenStartsTheGraceOver, model                              |
| W-streak-restarts              | Discovered `markGone`   | goneIsRetired…, model                                                  |
| W-gone-keeps-repos             | Discovered `markGone`   | goneIsRetired…, model                                                  |
| W-forget-unguarded             | Discovered `forget`     | goneIsRetired…, model                                                  |
| W-forget-ask-early             | Discovered `forget`     | goneIsRetired…, model                                                  |
| W-retire-unconfirmed           | Discovered              | aListingIsWhatTheInstallationHasRetiringOnlyWhatIsConfirmed, model     |
| W-recheck-after-grace          | Discovered `markGone`   | goneIsRetired…, aSightingWithinTheGraceBringsItBack                    |
| W-again-settles                | Discovered              | aRepositoryMissingFromAListingOfSeveralPagesIsRetiredOnlyWhenConfirmed |
| W-unknown-config-zero-listing  | Discovered              | aConfigFileGitHubWouldNotShowKeepsWhatItHad                            |
| W-unknown-config-zero-repo     | Discovered              | aConfigFileGitHubWouldNotShowKeepsWhatItHad                            |
| W-settle-keeps-tries           | Discovered settling     | anAskAskedAgainWhileItsReadSucceededStartsItsTriesOver                 |
| W-known-no-states              | Discovered `askLast`    | theScanAsksAPageAtATime…                                               |
| W-secrets-open-range           | Discovered `askLast`    | theScanAsksAPageAtATime…                                               |
| W-served-unbounded             | Discovered settling     | aWriteSettlesAtMostMaxServedAsks                                       |
| K-on-ignores-suspended         | Workspaces `isOn`       | aSuspendedInstallationsRepositoriesStayButAreOff                       |
| K-reposOn-ignores-suspended    | Workspaces `reposOn`    | aSuspendedInstallationsRepositoriesStayButAreOff                       |
| D-other-app-proceeds           | drain                   | aRunAsAnotherAppDoesNothingAndFailsLoudly, model                       |
| D-retire-all-lacking           | drain                   | aRepositoryMissingFromAListingOfSeveralPages…, model                   |
| D-name-taken-not-retired       | drain                   | model                                                                  |
| D-confirm-ignores-id           | drain `confirmGone`     | model                                                                  |
| D-confirm-ignores-owner        | drain `confirmGone`     | model                                                                  |
| D-confirm-uncapped             | drain                   | noMoreThanTheCapAreConfirmedAReadTheRestNextRun                        |
| D-unconfirmed-settles          | drain                   | aRepositoryMissingFromAListingOfSeveralPages…                          |
| D-unreadable-as-false          | drain                   | aRepositoryGraphqlWillNotShowKeepsItsConfigAndTheRestAreWritten        |
| D-too-large-no-account         | drain                   | model (convergence)                                                    |
| D-budget-first-stops           | drain `failed`          | aReadTooCostlyForARunWaitsBehindTheOthers                              |
| D-retry-at-once                | drain `failed`          | aFailingInstallationWaitsItsTurn…, model (backoff)                     |
| D-repo-id-unchecked            | drain                   | aNameThatAnswersForAnotherRepositoryOrNoRowAsksForTheInstallation      |
| D-repo-owner-any               | drain                   | aPublicRepositoryOfAnotherInstallation…, model (tenancy)               |
| D-repo-missing-written         | drain                   | aRepositoryGitHubCannotShowByItsNodeAsksForTheInstallation             |
| D-repo-first-failure-escalates | drain                   | aRepositoryReadThatFailsIsATryNotAnInstallationRead                    |
| D-forget-room-short            | drain                   | aGoneInstallationsForgettingGoesInChunksWithinItsBudget                |
| D-unit-room-short              | drain                   | aRunSpendsAtMostItsBudgetsAndLeavesTheRest                             |
| D-sizes-unchecked              | drain                   | aRunsSizesPastWhatTheStoreTakesAreRefused                              |
| D-not-gone-forgets             | drain                   | aGoneInstallationIsRetiredAtOnceAndForgottenAfterTheGrace              |
| S-busy-proceeds                | scan                    | aScanHeldByAnotherDoesNothing                                          |
| S-other-app-proceeds           | scan                    | aRunAsAnotherAppDoesNothingAndFailsLoudly                              |
| S-no-release                   | scan                    | aScanStopsAtItsBudgetAndFailsTypedOnAnotherFailure                     |
| G-node-error-fails-all         | Installations           | oneUnreadableNodeLeavesTheRestAnswered                                 |
| G-unreadable-as-missing        | Installations           | oneUnreadableNodeLeavesTheRestAnswered                                 |
| G-never-too-large              | Installations           | anInstallationTooLargeToReadSaysSoWithItsSize                          |
| G-error-node-shown             | Installations           | oneUnreadableNodeLeavesTheRestAnswered                                 |

### `R-keys-zero-installation`: withdrawn in round three (not equivalent; see above)

Kept as round two wrote it, for the record:

`Discovered.keys`: an installation id of 0 let through the TypeScript check.

To differ, the statement must take a 0 that the check would have refused. Every statement that
writes an ask writes `reread_asks.installation`, whose `CHECK (installation > 0)` refuses it, and
the failure is a `StoreError` either way, with nothing written: the batch or statement fails
whole. The check stays so the refusal says what it refuses before reaching D1.

### `TP2-listing-transfer-not-mine`: the transfer's retiring without `installation_id <> mine`

`writeInstallation`, the statement that retires live rows of listed ids in another installation.

Without the predicate it retires this installation's own live rows of listed ids too. To differ,
one of those rows must end the batch retired, or a later statement must act on it as retired.
The upsert at the batch's end writes every listed id and sets `gone_at = NULL` on any row
with `gone_at IS NOT NULL`, so each is live again, with its settings (the same row), before the
batch commits. The placeholder step between skips retired rows, so a name swap among them goes
straight to its final names in the upsert; the unique live-name index cannot fire there, because
each row is made live with a name no other live row of the installation holds (the listed names
are distinct, and every other live row's name was moved through the placeholder or retired).

### `TP3-placeholder-mine`: the placeholder step without `repos.installation_id = mine`

`writeInstallation`, the step that moves a mismatched name to `'~' || repo_id`.

Without the predicate it would move the names of live rows of listed ids in other
installations. The statement before it retires exactly those (live rows of listed ids outside
this installation), so when it runs there are none left to match; the `repos_live_id` index keeps
one live row per id in the first place. Equivalent as long as the transfer step precedes it, which
the batch's order fixes.

### `TP5-repo-transfer-not-inst`: `writeRepository`'s transfer without `installation_id <> I`

As TP2, for one repository: it retires this installation's own live row of the id, and the
upsert after it, in the same batch, makes the same row live again with its settings
(`gone_at IS NOT NULL` is one of its conditions). The name it gets is free in the installation:
the batch writes only when no other live row of the installation holds it (`taken`).

## Round one

Kept as written then; its one equivalent, `covered-not-due`, is withdrawn above.
