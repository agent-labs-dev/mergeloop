# Mutation pass: `@mergeloop/handlers` and the Worker's wiring

Each mutant was applied alone, the guarding suite run (`packages/handlers`: `vitest run --bail 1`;
`apps/server`: `vitest run --project unit --bail 1`), and the source restored. The scripts were
throwaway (`/tmp/handlers-auth-author/mutate*.py`); the table is what they printed. A survivor was
a missing test until shown otherwise: the first run's survivors A5, A7, A8 and R6 got
`test/mounts.test.ts`, and were killed on the rerun.

59 mutants: 56 killed, 2 equivalent (below), 1 control.

| id  | where                   | mutant                                                    | killed by                                                            |
| --- | ----------------------- | --------------------------------------------------------- | -------------------------------------------------------------------- |
| C1  | common.ts               | `workspace` ignores the caller                            | rust: an_mcp_tool_calls_its_route                                    |
| C2  | common.ts               | out-of-range id answers workspace 0                       | settings: out-of-range id                                            |
| C3  | common.ts               | out-of-range id skips the user check (token 404, not 403) | settings: out-of-range id                                            |
| C4  | common.ts               | every auth refusal answered 404                           | settings: out-of-range id                                            |
| C5  | common.ts               | an absent field passed as `undefined`                     | **equivalent**                                                       |
| C6  | common.ts               | an out-of-range query value loses its digits              | **equivalent**                                                       |
| C7  | common.ts               | a flow's reply dropped for an empty 200                   | secrets: hosted App (the walk's seed)                                |
| A1  | auth.ts                 | session ignores the request's headers                     | rust: an_mcp_tool_calls_its_route                                    |
| A2  | auth.ts                 | manifest ignores the setup session                        | rust: creating_the_app_survives_a_restart                            |
| A3  | auth.ts                 | setup callback ignores the browser                        | rust: creating_the_app_survives_a_restart                            |
| A4  | auth.ts                 | sign-in callback ignores the browser                      | rust: a_sign_in_survives_a_restart                                   |
| A5  | auth.ts                 | logout ignores the cookie                                 | mounts: logout ends the session                                      |
| A6  | auth.ts                 | login drops the install context                           | rust: install_context_survives_sign_in_but_not_a_new_login           |
| A7  | auth.ts                 | installed drops its query                                 | mounts: installed                                                    |
| A8  | auth.ts                 | unlock ignores its body                                   | mounts: unlock                                                       |
| O1  | oauth.ts                | `/mcp` resource metadata mounted as the server's          | rust: an_mcp_client_finds_how_to_sign_in                             |
| O2  | oauth.ts                | consent page ignores the browser                          | consent: an_mcp_sign_in_gives_its_code_only_after_the_user_allows_it |
| O3  | oauth.ts                | consent answer ignores the browser                        | consent: same                                                        |
| O4  | oauth.ts                | token drops its form                                      | rust: an_mcp_client_trades_its_code_for_a_session                    |
| O5  | oauth.ts                | register drops its body                                   | rust: an_mcp_client_finds_how_to_sign_in                             |
| O6  | oauth.ts                | authorize drops its query                                 | rust: an_mcp_sign_in_returns_to_the_client                           |
| S1  | settings.ts             | settings view without the caller check                    | settings: out-of-range id                                            |
| S2  | settings.ts             | set key without the caller check                          | the caller walk                                                      |
| S3  | settings.ts             | `void id;` added: a no-op                                 | control: survives by construction                                    |
| S4  | settings.ts             | an unsupported provider accepted                          | settings: refusals                                                   |
| S5  | settings.ts             | the key not trimmed                                       | settings: the view, byte for byte                                    |
| S6  | settings.ts             | a refused key stored                                      | settings: refusals                                                   |
| S7  | settings.ts             | the view's hint emptied                                   | settings: the view, byte for byte                                    |
| S8  | settings.ts             | poll's two writes in the other order                      | settings: the two writes of a poll                                   |
| S9  | settings.ts             | a refused poll keeps the sign-in                          | settings: refused poll                                               |
| S10 | settings.ts             | removal keeps the sign-in                                 | settings: the two writes of a removal                                |
| S11 | settings.ts             | defaults saved unchecked                                  | settings: defaults 422                                               |
| S12 | settings.ts             | the label not trimmed                                     | settings: defaults saved trimmed                                     |
| S13 | settings.ts             | a key stored in another workspace's scope                 | settings: the view, byte for byte                                    |
| S14 | settings.ts             | repo defaults without the caller check                    | the caller walk                                                      |
| S15 | settings.ts             | poll without a sign-in under way                          | settings: poll 409                                                   |
| S16 | settings.ts             | a provider down answered 422, not 502                     | settings: refusals                                                   |
| S17 | settings.ts             | the review override dropped                               | settings: defaults saved                                             |
| S18 | settings.ts             | ChatGPT start without the caller check                    | the caller walk                                                      |
| S19 | settings.ts             | poll without the caller check                             | the caller walk                                                      |
| S20 | settings.ts             | ChatGPT removal without the caller check                  | the caller walk                                                      |
| S21 | settings.ts             | set defaults without the caller check                     | the caller walk                                                      |
| S22 | settings.ts             | delete key without the caller check                       | the caller walk                                                      |
| R1  | reviewSettings.ts       | review settings without the caller check                  | rust: the_agents_review_shows_and_its_settings_save                  |
| R2  | reviewSettings.ts       | set review settings without the caller check              | the caller walk                                                      |
| R3  | reviewSettings.ts       | an unset `require_resolved` reset to true                 | review: a PUT keeps what it leaves out                               |
| R4  | reviewSettings.ts       | overruled counts agreement                                | the track record past a page                                         |
| R5  | reviewSettings.ts       | the track record stops at one page                        | the track record past a page                                         |
| R6  | reviewSettings.ts       | 100% falls off the last band                              | mounts: holds 100% with 95%                                          |
| R7  | reviewSettings.ts       | the first of a kind given twice stands                    | review: a PUT keeps what it leaves out                               |
| K1  | OneClock.ts             | ports off one clock                                       | clock: a port's handlers                                             |
| K2  | OneClock.ts             | the caller's check off the route's clock                  | clock: callerOnOneClock                                              |
| K3  | OneClock.ts             | the fixed clock reads through                             | clock: oneClock                                                      |
| W2  | apps/server Services.ts | the public URL not passed to `Auth`                       | server: points an MCP client at the sign-in                          |
| W4  | apps/server Secrets.ts  | repo defaults bound when unset                            | server: secrets                                                      |

"The caller walk" kills show in the fixtures' test too: a swapped group's walk then finds a
breach outside that group, which that test refuses.

## Equivalent mutants

**C5: `fieldsOf` appends a field whose value is `undefined`.** Every argument `fieldsOf` gets is
a value the route's schema decoded, whose optional fields are `Schema.optionalKey`: a field the
client left out is no key at all, never a key holding `undefined`, and JSON cannot send
`undefined`. `Object.entries` never yields one, so the guard never fires. It stays as the
statement of what the function does with an absent field.

**C6: an out-of-range query value goes to the flow as `[object Object]`, not its digits.** The
only out-of-range query a route of these groups decodes is `installation_id` (`login`,
`installed`), a `u64` past 2^53 - 1. Its flows read it with `parseU64`, which refuses anything
past a safe integer with `installation_id: invalid digit found in string`, and refuses
`[object Object]` with the same words: the answer is the same 400 either way. Passing the digits
is what keeps the mount faithful once the flows take a full `u64` (the Rust does: it would set
`mp_install` to the digits), and that difference lives in `@mergeloop/auth`, not here.

# Round 2: this round's changes, and the review's survivors

38 mutants (`/tmp/handlers-auth-author/mutate3.py`), each alone, against the suites that guard
it (`packages/auth`, `packages/handlers`, `apps/server` unit, by mutant). The first run left G2,
G5 and I3, which got tests in `origin.test.ts` and `internal.test.ts` and were killed on the
rerun. 37 killed, 1 equivalent.

| id  | where               | mutant                                     | killed by                                                  |
| --- | ------------------- | ------------------------------------------ | ---------------------------------------------------------- |
| D1  | auth sessions.ts    | a step begun at the deadline runs          | recheck: aStepBegunAtItsInstantIsRefused…                  |
| D2  | auth sessions.ts    | each step gets the whole bound again       | recheck: aDeadlineFiresWhenTheWallClockStandsStill         |
| D3  | auth sessions.ts    | elapsed time never passes                  | recheck: same                                              |
| D4  | auth sessions.ts    | the bound starts on the wall clock         | recheck: same                                              |
| K1  | OneClock.ts         | a nested `oneClock` reads afresh           | clock: a request through MCP                               |
| K2  | OneClock.ts         | the instant not kept for nested reads      | clock: a request through MCP                               |
| K3  | mcp Server.ts       | `/mcp` off one clock                       | clock: a request through MCP                               |
| K4  | Mount.ts            | the caller's check off the request's clock | clock: a request through MCP                               |
| K5  | Mount.ts            | `/mcp` mounted without the clock           | clock: a request through MCP                               |
| K6  | auth.ts             | auth's ports off one clock                 | gaps: a session's check claims it at the request's instant |
| K7  | oauth.ts            | OAuth's ports off one clock                | **equivalent**                                             |
| I1  | auth errors.ts      | redirects carry the internal reason        | internal: tells the browser                                |
| I2  | auth setup.ts       | login and setup redirect the reason        | internal: tells the browser                                |
| I3  | auth signIn.ts      | the MCP client told the reason             | internal: a failed MCP sign-in                             |
| J1  | api Errors.ts       | a route quotes the body                    | secrets: a malformed body                                  |
| J2  | mcp Server.ts       | `/mcp` quotes the body                     | secrets: a malformed body                                  |
| G1  | Origin.ts           | a POST skips the check                     | origin: refused before it acts                             |
| G2  | Origin.ts           | a bearer held to the check                 | origin: a bearer beside a cookie                           |
| G3  | Origin.ts           | `Origin` not read                          | origin: refused before it acts                             |
| G4  | Origin.ts           | `same-site` passes                         | origin: refused before it acts                             |
| G5  | Origin.ts           | a request without cookies refused          | origin: a request with no cookie                           |
| G6  | Origin.ts           | the origin check not mounted               | origin: refused before it acts                             |
| G7  | Origin.ts           | only exact paths uncached                  | the caller walk (no-store)                                 |
| G8  | Origin.ts           | `/auth/` and `/setup/` cacheable           | server: no cache keeps what is private                     |
| R1  | common.ts           | the repo check skipped                     | gaps: rate limit in a caller's check                       |
| R2  | settings.ts         | a repo write without the workspace check   | the caller walk                                            |
| C1  | server PublicUrl.ts | http accepted outside dev                  | server: the public URL                                     |
| C2  | server PublicUrl.ts | any scheme accepted                        | server: the public URL                                     |
| C3  | server Secrets.ts   | the dev key accepted outside dev           | server: the secrets                                        |
| C4  | server Secrets.ts   | the dev routes' switch unbound on a deploy | server: the Worker's wiring                                |
| V1  | InstanceDefaults.ts | no model needed for OpenAI                 | gaps: InstanceDefaults                                     |
| V2  | InstanceDefaults.ts | a float or hex batch size                  | gaps: InstanceDefaults                                     |
| V3  | InstanceDefaults.ts | the config unchecked                       | gaps: InstanceDefaults                                     |
| V4  | common.ts           | `internal()` loses its tag                 | gaps: an internal error                                    |
| V5  | common.ts           | `authError` at time zero                   | gaps: rate limit's Retry-After                             |
| V6  | settings.ts         | `interval_secs` not cut to u32             | gaps: interval past 2^32                                   |
| V7  | reviewSettings.ts   | under 50% falls off the first band         | gaps: the bands                                            |
| V8  | reviewSettings.ts   | a prototype key read as an answer          | gaps: the bands                                            |

**K7: OAuth's ports off one clock.** Each OAuth flow reads the wall clock once, at its start
(`Auth`'s `at`), and hands that instant to every store call it makes: `takeLoginCode`,
`createConsent`, `takeConsent`, `createLoginCode` all take the time as an argument. The one store
that stamps time on its own, the D1 `SecretRows.put`, is reached only through `vault.set`, which
no OAuth flow calls; `vault.seal` and `vault.open` read no clock. So a second read cannot happen
inside an OAuth route, with the wrapper or without. It stays, so a later flow that does write a
secret runs on the request's instant.

## The history slice: the queue's history, review statistics, billing

Aimed at tenant predicates, windows, cursors and rounding, in `queue.ts`, `reviewStats.ts`,
`billing.ts` and the reads they added to `@mergeloop/workspace` (`History.events`,
`History.reposNamed`, `SpendStats.first`, `Billing.seatCount`). Each applied alone, the source
restored after; tiers in order, the first to fail kills: the test project's typecheck, then
`history.test.ts`, `stats.test.ts` and `walk.test.ts`, then `packages/workspace` whole, then
`packages/handlers` whole, each `--bail 1`. The script was throwaway
(`/tmp/handlers-history-author/mutate.py`).

A mutant the typecheck alone killed says nothing of the tests: each such was written again to
compile (`b`), and its row is the rewrite's. Two first missed their text after Biome reformatted
it (Q4, Q7) and were retargeted. The first run's survivors Q1, Q2, Q30, Q31, B7, B9, B12, and the
retargeted Q7, each got a test (`history.test.ts`, "what the mutation pass asked for") and were
killed on the rerun.

60 mutants: 57 killed, 2 equivalent (below), 1 control. Six (Q7b, Q26b, Q27, W1, W2b, W3) were of the
events read, since taken out with the route (it reads the repo's object): their rows went with it;
54 remain.

| id   | where                | mutant                                                 | killed by                                                           |
| ---- | -------------------- | ------------------------------------------------------ | ------------------------------------------------------------------- |
| Q1   | queue.ts             | an out-of-range workspace read as workspace 1          | history: an installation id past what JavaScript holds              |
| Q2   | queue.ts             | events: an out-of-range workspace read as 1            | history: an installation id past what JavaScript holds              |
| Q3   | queue.ts             | the readable repos: every repo found, the asked too    | rust: a_user_reaches_only_the_repos_they_can_read                   |
| Q4b  | queue.ts             | a name no live repo has reads every readable repo      | stats: the comparison with the Rust                                 |
| Q5b  | queue.ts             | the repos' rows narrowed to the asked repo             | stats: the comparison with the Rust                                 |
| Q6   | queue.ts             | the developers narrowed to the author                  | stats: the comparison with the Rust                                 |
| Q8   | reviewStats.ts       | `void 0;` added                                        | control: survives by construction                                   |
| V1   | reviewStats.ts       | review statistics of every repo, not the readable      | rust: a_user_reaches_only_the_repos_they_can_read                   |
| V2   | reviewStats.ts       | review statistics given the author                     | **equivalent**                                                      |
| Q9   | queue.ts             | days 0 accepted                                        | history: one PR of a repo is from any time                          |
| Q10  | queue.ts             | days 365 refused                                       | history: a bad repo or window is 400                                |
| Q11  | queue.ts             | the previous window reaches now                        | stats: the comparison with the Rust                                 |
| Q12  | queue.ts             | the current window a day longer                        | stats: the comparison with the Rust                                 |
| Q13  | queue.ts             | a day fewer merged by day                              | history: with a repo, the repos' rows are the author's              |
| Q14  | queue.ts             | steps of every repo of the author                      | stats: the comparison with the Rust                                 |
| Q15  | queue.ts             | runs of every author                                   | stats: the comparison with the Rust                                 |
| Q16  | queue.ts             | a PR of a repo read in the window                      | history: one PR of a repo is from any time                          |
| Q17  | queue.ts             | a PR without a repo narrows                            | history: one PR of a repo is from any time                          |
| Q18  | queue.ts             | removed misses `merged-outside`                        | history: outcome, author and the window                             |
| V3   | reviewStats.ts       | the review window a day longer                         | stats: the comparison with the Rust                                 |
| V4   | reviewStats.ts       | the review read a second early                         | stats: the comparison with the Rust                                 |
| Q19  | queue.ts             | the statistics read a minute late                      | stats: the comparison with the Rust                                 |
| Q20  | queue.ts             | a short page gives a cursor                            | history: a short page has no cursor                                 |
| Q21  | queue.ts             | the cursor one below the page's last                   | walk: the cursor is workspace 2's own                               |
| Q22  | queue.ts             | a page of 51                                           | walk: the cursor is workspace 2's own                               |
| Q23  | queue.ts             | a negative cursor reaches the store                    | history: a cursor at or below 0                                     |
| Q24  | queue.ts             | a cursor past the largest reads nothing                | history: a cursor at or below 0, or past what JavaScript holds      |
| Q25  | queue.ts             | a PR past the largest dropped from the query           | history: one PR of a repo is from any time                          |
| W4   | workspace History.ts | names of former repos too                              | workspace: aTransferredRepoLeavesItsHistoryWithItsOldInstallation   |
| W5   | workspace History.ts | names in every installation                            | workspace: aTransferredRepoLeavesItsHistoryWithItsOldInstallation   |
| W6   | workspace History.ts | a group's last run as its first                        | workspace: spendStatsSayWhichRunOfEachGroupCameFirst                |
| W7b  | workspace Billing.ts | seats counted across workspaces                        | workspace: seatCountIsTheWorkspacesOwn                              |
| Q28  | queue.ts             | run groups in reverse first-run order                  | stats: the comparison with the Rust                                 |
| Q29b | queue.ts             | no costliest-first                                     | api: llm_stats_group_by_model_and_effort_costliest_first            |
| Q30  | queue.ts             | the cost to sort by without review runs                | history: a review run's cost counts toward its model's place        |
| Q31  | queue.ts             | a model's first run its latest task's                  | history: of equal cost, a model comes where its earliest run came   |
| Q32  | queue.ts             | a repo's p95 is its p50                                | stats: the comparison with the Rust                                 |
| Q33  | queue.ts             | no developer is a bot                                  | stats: the comparison with the Rust                                 |
| V5   | reviewStats.ts       | the mean of reviews rounded                            | review_stats: a_pr_passes_on_its_first_approval_…                   |
| V6   | reviewStats.ts       | no wait answered 0                                     | review_stats: people_are_counted_by_the_prs_they_were_asked_about_… |
| B1   | billing.ts           | a trial's days rounded down                            | history: a trial's days left count its last day                     |
| B2   | billing.ts           | a trial past its end, negative                         | history: a trial's days left count its last day                     |
| B3   | billing.ts           | now's fraction of a second kept                        | **equivalent**                                                      |
| B4   | billing.ts           | past due not live                                      | history: checkout and the portal check what the Rust's check        |
| B5   | billing.ts           | a checkout of no seats                                 | history: checkout and the portal check what the Rust's check        |
| B6   | billing.ts           | a second trial                                         | history: checkout and the portal check what the Rust's check        |
| B7   | billing.ts           | a seat freed with billing off                          | history: with billing off, no seat is freed                         |
| B8   | billing.ts           | billing off shows the plan                             | lib: billing_shows_only_when_on                                     |
| B9   | billing.ts           | one page of seats                                      | history: the plan lists its seats a page at a time, up to the cap   |
| B10  | billing.ts           | the signature ignored                                  | lib: a_stripe_webhook_needs_billing_and_its_signature               |
| B11  | billing.ts           | another product's subscription saved, as workspace 1's | history: Stripe's webhook saves the subscription it names           |
| B12  | billing.ts           | the webhook's Stripe failure a 502                     | history: Stripe failing under the webhook is a 500                  |
| B13  | billing.ts           | checkout without the account                           | history: checkout and the portal check what the Rust's check        |
| B14b | billing.ts           | the portal without a subscription                      | history: checkout and the portal check what the Rust's check        |

B11 takes two edits (the check out, the installation defaulted), so it ran by hand, the same
way.

**V2: the author handed to the review statistics.** `History.reviewStats` reads the slice's
repo and readable repos and, by its contract ("The author is ignored"), never its author: no
statement it makes binds it. So the slice it is given with an author and without it read the same
rows. The comparison asks `/history/review` with an author (four queries a history) and holds
each answer to the Rust's, which reads every author's; a store that began to read the author
would fail there. The handler passes `None` to say what the Rust does, not to change a result.

**B3: now's fraction of a second.** The Rust's clock reads whole seconds; ours keeps the
milliseconds unless floored. A trial's end, `E`, is whole seconds (Stripe's). With `x = E -
floor(N)` an integer and `y = E - N = x - f`, `0 <= f < 1`, and a day `D = 86400`: if `x <= 0`,
both clamp to 0; if `x = kD + j`, `1 <= j <= D`, then `kD < y <= x`, so `ceil(y / D) = ceil(x /
D) = k + 1`; if `x = kD`, `k >= 1`, then `(k - 1)D < y <= kD`, so both are `k`. The floor stays,
to say the Rust's second-grained clock, not because a request could tell.

## The history slice, round 2

The second review's changes (the asked repo kept, names in a person's order, a statistic's ranks
from one read, billing's switch, `events` back to 501, a cursor that keeps its filters), and every
tenant predicate of the store reads the routes make. Tiers as before, but a mutant of
`packages/workspace` runs that package's suite first: a row killed by `handlers` there would be a
predicate only the handlers' walk caught, and none is. The script was throwaway
(`/tmp/handlers-history-author/mutate2.py`). Typecheck-only kills were written again (`b`).
Survivors R1, R2 and R12 each got a test and were killed on the rerun.

34 mutants: 31 killed, 2 equivalent (below), 1 control.

| id   | where                | mutant                                              | killed by                                                                      |
| ---- | -------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------ |
| T1   | workspace History.ts | every slice without its installation                | workspace: spendsAreTheAgentRunsOfTheWindow                                    |
| T2   | workspace History.ts | review stats: first reviews of every installation   | workspace: aTransferredRepoLeavesItsHistoryWithItsOldInstallation              |
| T3   | workspace History.ts | review stats: an earlier review in any installation | workspace: aPrIsFirstReviewedByItsOwnInstallationsReviews                      |
| T4   | workspace History.ts | review stats: a PR's reviews in every installation  | workspace: eachSeesOnlyItsOwnThroughEveryHistoryMethod                         |
| T5   | workspace History.ts | runs: the author from any installation's exit       | workspace: aRunCountsForAnAuthorByItsOwnInstallationsExit                      |
| T6   | workspace History.ts | a row's name from any installation's repo           | workspace: aTransferredRepoLeavesItsHistoryWithItsOldInstallation              |
| T7   | workspace History.ts | names in every installation                         | workspace: aTransferredRepoLeavesItsHistoryWithItsOldInstallation              |
| T8   | workspace Billing.ts | a subscription of any workspace                     | workspace: eachReadAndWriteIsOneInstallations                                  |
| T9   | workspace Billing.ts | seats of every workspace                            | workspace: anUninstalledAppsRowsGoInChunksAndItsHistoryWaits                   |
| T10  | workspace Billing.ts | a seat freed in every workspace                     | workspace: eachReadAndWriteIsOneInstallations                                  |
| T11  | workspace History.ts | narrowed to repos of every installation             | workspace: developerStatsBindOnlyTheReposWithAnExitOfTheWindow…                |
| R1   | queue.ts             | the asked repo read again though nothing was cut    | history: nothing cut, an asked repo with no exit of the window is read no more |
| R2   | queue.ts             | the asked repo added though it was kept             | history: the asked repo's row is read once more only when a period cut it      |
| R3   | queue.ts             | the asked repo's row dropped                        | history: a repo asked for by name is in its own statistics                     |
| R4   | queue.ts             | the previous period without the asked repo          | history: a repo asked for by name is in its own statistics                     |
| R5b  | queue.ts             | names by bytes                                      | history: repos and developers are listed without regard to ASCII case          |
| R6   | queue.ts             | names equal but for case left unordered             | **equivalent**                                                                 |
| R7   | queue.ts             | repos of one name left unordered by id              | **equivalent**                                                                 |
| R8   | queue.ts             | developers in the store's order                     | history: repos and developers are listed without regard to ASCII case          |
| R9   | queue.ts             | current repos in the store's order                  | history: a repo asked for by name is in its own statistics                     |
| R10  | workspace History.ts | the readable repos not narrowed                     | workspace: developerStatsBindOnlyTheReposWithAnExitOfTheWindow…                |
| R11  | workspace History.ts | the values not materialised                         | workspace: developerStatsBindOnlyTheReposWithAnExitOfTheWindow…                |
| R12  | workspace History.ts | ranks read from the top                             | workspace: percentilesReadTheirRanksFromTheBottom                              |
| R13  | workspace History.ts | narrowed over a window twice as long                | workspace: developerStatsBindOnlyTheReposWithAnExitOfTheWindow…                |
| R14  | Stripe.ts            | some of Stripe's bindings: billing off, not a stop  | history: billing is on only with all three of Stripe's bindings                |
| R15  | Stripe.ts            | billing always on                                   | history: billing is on only with all three of Stripe's bindings                |
| R16  | server Secrets.ts    | the webhooks' secret not bound                      | server: binds Stripe's three when all are set                                  |
| R17b | queue.ts             | events without the caller's check                   | lib: a_user_reaches_only_the_repos_they_can_read                               |
| R18  | queue.ts             | a cursor drops the outcome                          | the caller walk (`queue.history/cursor+outcome`)                               |
| R19  | queue.ts             | a cursor drops the author                           | the caller walk (`queue.history/cursor+author`)                                |
| R20  | queue.ts             | a cursor drops the repo                             | the caller walk (`queue.history/cursor+repo`)                                  |
| R21  | queue.ts             | ejected shown as removed                            | history: an exit shows how it left and its time in each step                   |
| R22  | queue.ts             | an exit's steps always empty                        | history: an exit shows how it left and its time in each step                   |
| C1   | queue.ts             | `void 0;` added                                     | control: survives by construction                                              |

**R6: names equal but for case.** `byName` breaks a tie of the lowered names by bytes. Two names
it is asked to order never differ only in case: GitHub's logins, and its repo names within an
owner, are unique ignoring case, and the statistics list only live repos the user reads, one per
name in an installation. And were two such to meet, both lists arrive from the store sorted by
bytes, and the sort is stable: a tie left at 0 keeps that order, the order the tie-break gives.

**R7: repos of one name, by id.** The same: a period's rows are of live repos the user reads,
and an installation has at most one live repo of a name (`repos_live_name`), so no two rows share
a name for the id to order.

## The repos slice: the repo list, a repo's config and skill on GitHub

Each mutant applied alone, then, until one failed: `packages/github`'s suite (for its own files),
`vitest run --bail 1 test/repos.test.ts test/proposals.test.ts test/walk.test.ts`, then the rest of
the handlers' suite; the source restored. The script was throwaway
(`/tmp/handlers-repos-author/mutate.py`). Aimed at which token a call carries, the checks before a
write, the order of writes, and a file's bytes.

69 mutants: 51 killed on the first run; 18 survived, each a missing test, written in
`repos.test.ts` ("the checks before a write, each its own test"), and killed on the rerun. G4 and
G16 were run again too: G4's first kill was a test of another file (`checkReads`), failing beside
it under load, and G4 was rewritten for the change that accepts both forms of a bot's GraphQL
login; both are killed by their own tests. No equivalent.

| id  | where                 | mutant                                    | killed by                                                                                                           |
| --- | --------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| G1  | github files.ts       | a proposal edits another's open PR        | files: writes nothing to a PR another author opened from the branch                                                 |
| G2  | github files.ts       | a proposal pushes over another's branch   | files: writes nothing to a person's branch of the same name                                                         |
| G3  | github files.ts       | any author named like the bot is ours     | files: objects come back by lookup; only the repo's own PR is one, the bot's ours                                   |
| G4  | github files.ts       | GraphQL's bot login read as REST's        | round 2, files: objects come back by lookup; only the repo's own PR is one, the bot's ours                          |
| G5  | github files.ts       | the push is not forced                    | files: opens the PR on a new branch, its writes in the Rust's order and bodies                                      |
| G6  | github files.ts       | a branch made meanwhile taken as ours     | files: a branch made between the push and its creation is left alone unless at the commit                           |
| G7  | github files.ts       | a PR found again edited whoever's         | files: a PR GitHub says exists is read again, and updated only if MergeLoop's                                       |
| G8  | github files.ts       | an update leaves the PR's body            | walk: leaves GitHub, once sent again, as one whole request does                                                     |
| G9  | github files.ts       | the commit has no parent                  | files: opens the PR on a new branch, its writes in the Rust's order and bodies                                      |
| G10 | github files.ts       | a file's bytes trimmed                    | files: opens the PR on a new branch, its writes in the Rust's order and bodies                                      |
| G11 | github files.ts       | removed copies stay                       | files: opens the PR on a new branch, its writes in the Rust's order and bodies                                      |
| G12 | github files.ts       | a fork's PR taken as the repo's           | files: objects come back by lookup; only the repo's own PR is one, the bot's ours                                   |
| G13 | github files.ts       | the open PR asked by branch alone         | files: the open PR is the first of the repo's own branch, the bot's ours                                            |
| G14 | github files.ts       | opening the PR retried                    | files: opening the PR is sent once; a 5xx says GitHub may have done it                                              |
| G15 | github files.ts       | a split tree's halves in the other order  | files: a tree GitHub times out on goes in halves, each on the one before                                            |
| G16 | github files.ts       | the branch never read before a push       | round 2, files: opens the PR on a new branch, its writes in the Rust's order and bodies                             |
| L1  | github user/labels.ts | a refused label is no refusal             | files: a refusal is the user's: 403 forbidden, 401 revoked, a 5xx sent once                                         |
| L2  | github user/labels.ts | a label already off fails                 | files: are put on and taken off with the user's token                                                               |
| H1  | repoGitHub.ts         | the push check skipped                    | repos: propose_repo_config: reads as the App, asks whether the user may push, pushes as the App, labels as the user |
| H2  | repoGitHub.ts         | a 403 on the push check reads as may push | **survived**; round 2, repos: a push check GitHub refuses, 403, is no push                                          |
| H3  | repoGitHub.ts         | a refused label is internal               | walk: every route answers each kind of caller as the Rust's rule says                                               |
| H4  | repoGitHub.ts         | a rate limit without Retry-After          | repos: a used up rate limit is 503, with Retry-After, saying when it resets                                         |
| H5  | repoGitHub.ts         | every installation acts as installation 1 | **survived**; round 2, repos: a repo of another installation is read and written as that installation               |
| H6  | repoGitHub.ts         | update's GitHub failure 500, not 502      | **survived**; round 2, repos: update's rewrite GitHub refuses is 502, saying what failed                            |
| H7  | repoGitHub.ts         | the push check asks only for reading      | repos: a refused label is the PR's note, the user's to read; a refused push the caller's 403                        |
| P1  | repoSettings.ts       | propose takes a GitHub token              | walk: every route answers each kind of caller as the Rust's rule says                                               |
| P2  | repoSettings.ts       | queued without its label                  | repos: propose_repo_config: reads as the App, asks whether the user may push, pushes as the App, labels as the user |
| P3  | repoSettings.ts       | propose dequeues another's PR             | **survived**; round 2, repos: propose leaves another's queued PR queued, though its file would lose comments        |
| P4  | repoSettings.ts       | propose asks nothing before its writes    | repos: propose_repo_config: reads as the App, asks whether the user may push, pushes as the App, labels as the user |
| P5  | repoSettings.ts       | a PR losing comments stays queued         | repos: propose_repo_config: a PR that would lose comments is dequeued as the user first, and held                   |
| P6  | repoSettings.ts       | setup without the skill                   | walk: every route answers each kind of caller as the Rust's rule says                                               |
| P7  | repoSettings.ts       | a PR losing comments queued               | repos: propose_repo_config: a PR that would lose comments is dequeued as the user first, and held                   |
| P8  | repoSettings.ts       | the same settings proposed again          | **survived**; round 2, repos: settings the default branch has already are 409; settings that cannot run 422         |
| P9  | repoSettings.ts       | unchecked settings proposed               | **survived**; round 2, repos: settings the default branch has already are 409; settings that cannot run 422         |
| P10 | repoSettings.ts       | set up and update titles swapped          | repos: propose_repo_config: reads as the App, asks whether the user may push, pushes as the App, labels as the user |
| P11 | repoSettings.ts       | a legacy file's defaults not inherited    | **survived**; round 2, repos: a file at the old path follows the old label: it is not written                       |
| P12 | repoSettings.ts       | a current skill proposed again            | **survived**; round 2, repos: the current skill is 409, nothing proposed                                            |
| P13 | repoSettings.ts       | skill update past another's PR            | **survived**; round 2, repos: another's open PR is 409 before GitHub is asked anything as the caller                |
| P14 | repoSettings.ts       | an off repo updated                       | **survived**; round 2, repos: a repo turned off: update skips it, propose holds its PR, repos says off              |
| P15 | repoSettings.ts       | update labels another's PR                | **survived**; round 2, repos: another's open PR is 409 before GitHub is asked anything as the caller                |
| P16 | repoSettings.ts       | update's rewrite asks nothing first       | walk: every route answers each kind of caller as the Rust's rule says                                               |
| P17 | repoSettings.ts       | a PR changing the settings queued         | **survived**; round 2, repos: update leaves an open PR of MergeLoop's that changes the settings, unqueued           |
| P18 | repoSettings.ts       | skill view names another's PR             | repos: a view names only MergeLoop's PR: another's from the branch is none                                          |
| P19 | repoSettings.ts       | config view names another's PR            | walk: every route answers each kind of caller as the Rust's rule says                                               |
| P20 | repoSettings.ts       | follows inverted                          | walk: every route answers each kind of caller as the Rust's rule says                                               |
| P21 | repoSettings.ts       | a queued PR said unqueued                 | repos: a_skill_failure_keeps_what_the_settings_pr_did                                                               |
| P22 | repoSettings.ts       | dequeue leaves the priority label         | repos: propose_repo_config: a PR that would lose comments is dequeued as the user first, and held                   |
| P23 | repoSettings.ts       | no budget                                 | **survived**; round 2, repos: a budget stops the request past it, unsent                                            |
| P24 | repoSettings.ts       | labels read over the instance's defaults  | **survived**; round 2, repos: the label a PR is queued with is the workspace's, where the file names none           |
| P25 | repoSettings.ts       | every repo queues                         | **survived**; round 2, repos: a repo turned off: update skips it, propose holds its PR, repos says off              |
| P26 | repoSettings.ts       | an internal failure's reason shown        | repos: a_skill_failure_keeps_what_the_settings_pr_did                                                               |
| F1  | repoPlan.ts           | settings list's wording                   | proposals: is the Rust's, byte for byte, in every case                                                              |
| F2  | repoPlan.ts           | setup title                               | proposals: is the Rust's, byte for byte, in every case                                                              |
| F3  | repoPlan.ts           | rewrite body's comments clause            | proposals: is the Rust's, byte for byte, in every case                                                              |
| F4  | repoPlan.ts           | skill body's list                         | proposals: is the Rust's, byte for byte, in every case                                                              |
| F5  | repoPlan.ts           | empty commands kept                       | proposals: is the Rust's, byte for byte, in every case                                                              |
| F6  | repoPlan.ts           | label not trimmed                         | proposals: is the Rust's, byte for byte, in every case                                                              |
| F7  | repoPlan.ts           | a missing skill said outdated             | proposals: is the Rust's, byte for byte, in every case                                                              |
| F8  | repoPlan.ts           | a broken open PR rewritten                | repos: an_update_keeps_off_an_open_pr_that_changes_the_settings                                                     |
| F9  | repoPlan.ts           | a broken default branch dequeues          | proposals: is the Rust's, byte for byte, in every case                                                              |
| F10 | repoPlan.ts           | writes through a linked SKILL.md          | repos: a_skills_dir_that_links_elsewhere_at_any_step_is_left_alone                                                  |
| F11 | repoPlan.ts           | the update's branch never read            | proposals: is the Rust's, byte for byte, in every case                                                              |
| R1  | repos.ts              | set_repo needs only a reader              | repos: a_github_token_with_admin_turns_a_repo_on                                                                    |
| R2  | repos.ts              | set_repo ignores enabled                  | repos: a_github_token_with_admin_turns_a_repo_on                                                                    |
| R3  | repos.ts              | repos lists what the user cannot read     | repos: the_repos_listed_are_those_a_faked_github_gives_the_installation                                             |
| R4  | repos.ts              | repos unsorted                            | **survived**; round 2, repos: repos are listed by name, and found in the store past its first page                  |
| R5  | repos.ts              | on ignores enabled and suspension         | **survived**; round 2, repos: a repo turned off: update skips it, propose holds its PR, repos says off              |
| R6  | repos.ts              | set_repo asks GitHub for a known repo     | repos: set_repo keys a repo the store has no row of by GitHub's id, read as the installation                        |
| R7  | repos.ts              | the store read stops at a page            | **survived**; round 2, repos: repos are listed by name, and found in the store past its first page                  |

## The repos slice, round 2: what is MergeLoop's, and how a branch is written

Aimed at this round's code: which open PRs count, what GitHub must vouch for, the branch's
create-or-compare-and-swap, the checks around the PR's write and the label, the repair, the
listing, the admin check, the code spans and bounds, and the skill dir's rule. Each mutant
applied alone, then, until one failed: the suite of the package it is in (`packages/github`,
`packages/auth`), `vitest run --bail 1 test/guards.test.ts test/repos.test.ts
test/proposals.test.ts test/walk.test.ts`, then the rest of the handlers' suite; the source
restored. Throwaway script: `/tmp/handlers-repos-author/mutate2.py`.

46 mutants: 40 killed at once; 6 survived, each a missing test, written (`guards.test.ts`, "this
round's survivors"; `files.test.ts`, "MergeLoop's PR into another base is left"), and killed on
the rerun. N3, N8 and N15 failed their run without a named failure: each sent a request its
scripted fake had no answer for, which fails the test named. No equivalent.

| id  | where                     | mutant                                            | killed by                                                                                                           |
| --- | ------------------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| N1  | github: files.ts          | only the first open PR counted                    | files: writes nothing while any open PR from the branch is another's, whatever its base                             |
| N2  | github: files.ts          | unverified commits vouched for                    | files: a branch's head is ours only as GitHub vouches: verified, by web-flow, the bot's                             |
| N3  | github: files.ts          | any committer vouched for                         | files: a branch's head is ours only as GitHub vouches (an unscripted GET /app)                                      |
| N4  | github: files.ts          | the branch's slash unencoded                      | files: a branch's head is ours only as GitHub vouches: verified, by web-flow, the bot's                             |
| N5  | github: files.ts          | an absent branch moved, not created               | files: creates a branch read as absent, then opens the PR once the branch holds its commit                          |
| N6  | github: files.ts          | a branch made meanwhile said a refusal            | files: a branch made between the read and the creation stops it; a ruleset's refusal says so                        |
| N7  | github: files.ts          | the move from the wrong head                      | files: moves MergeLoop's branch from exactly the head it read, then updates its open PR                             |
| N8  | github: files.ts          | a lost reply read as a move by another            | files: a move GitHub refuses ... a lost reply is done                                                               |
| N9  | github: files.ts          | a moved branch said refused                       | files: a move GitHub refuses: moved meanwhile stops it, a refusal says so, a lost reply is done                     |
| N10 | github: files.ts          | no check before the PR's write                    | files: creates a branch read as absent, then opens the PR once the branch holds its commit                          |
| N11 | github: files.ts          | no check after the PR's update                    | files: moves MergeLoop's branch from exactly the head it read, then updates its open PR                             |
| N12 | github: files.ts          | an overtaken PR left saying the loser's           | files: overtaken after its PR's write, the PR says what the later commit says                                       |
| N13 | github: files.ts          | the repair writes the loser's again               | files: overtaken after its PR's write, the PR says what the later commit says                                       |
| N14 | github: files.ts          | the commit carries the title alone                | files: creates a branch read as absent, then opens the PR once the branch holds its commit                          |
| N15 | github: files.ts          | a full page of PRs taken as all                   | files: the open PRs are every one ... (an unscripted GET /app)                                                      |
| N16 | github: files.ts          | the PR into another base updated                  | **survived**; round 2, files: MergeLoop's PR into another base is left; one into the base is opened                 |
| N17 | github: files.ts          | a submodule read as nothing                       | files: objects come back by lookup; only the repo's own PR is one, the bot's ours                                   |
| N18 | github: files.ts          | a PR found again edited whoever's                 | files: a PR GitHub says exists is read again, and updated only if MergeLoop's                                       |
| N19 | github: user/asUser.ts    | a list ends only at a short page                  | readable: exactly 5,000 take 50 pages, and no 51st                                                                  |
| N20 | github: user/listing.ts   | too many a failure                                | readable: exactly a page takes one page; more than 5,000 are too many, said without a count                         |
| N21 | auth: caller.ts           | admin never checked now                           | caller: an admin check for a write asks GitHub now, with the caller's own token                                     |
| N22 | auth: caller.ts           | push taken for admin                              | caller: an admin check for a write asks GitHub now, with the caller's own token                                     |
| N23 | handlers: repoPlan.ts     | a line break left in a span                       | proposals: covers each kind, each proposal, and the refusals                                                        |
| N24 | handlers: repoPlan.ts     | a fence no longer than a run                      | proposals: covers each kind, each proposal, and the refusals                                                        |
| N25 | handlers: repoPlan.ts     | a span not padded at its backtick edge            | **survived**; round 2, guards: a span that starts or ends with a backtick is padded inside its fence                |
| N26 | handlers: repoPlan.ts     | a label unbounded                                 | guards: settings past what a config file holds are refused, 422, before GitHub hears                                |
| N27 | handlers: repoPlan.ts     | commands unbounded                                | guards: settings past what a config file holds are refused, 422, before GitHub hears                                |
| N28 | handlers: repoPlan.ts     | control characters let through                    | guards: settings past what a config file holds are refused, 422, before GitHub hears                                |
| N29 | handlers: repoPlan.ts     | a link at the top written through                 | repos: a_skills_dir_that_links_elsewhere_at_any_step_is_left_alone                                                  |
| N30 | handlers: repoPlan.ts     | a submodule at skills written through             | **survived**; round 2, guards: a skill dir is left alone at any step its parent names other than a dir or a file    |
| N31 | handlers: repoPlan.ts     | a link at SKILL.md written through                | repos: a_skills_dir_that_links_elsewhere_at_any_step_is_left_alone                                                  |
| N32 | handlers: repoPlan.ts     | a dir at SKILL.md written over                    | **survived**; round 2, guards: a skill dir is left alone at any step its parent names other than a dir or a file    |
| N33 | handlers: repoSettings.ts | no check before the label                         | **survived**; round 2, guards: a label is not even sent when the branch moved before it                             |
| N34 | handlers: repoSettings.ts | no check after the label                          | guards: A's label, held, lands on B's content, which B held back: it comes off again                                |
| N35 | handlers: repoSettings.ts | an overtaken label stays                          | guards: A's label, held, lands on B's content, which B held back: it comes off again                                |
| N36 | handlers: repoSettings.ts | a stack of any size dequeued                      | guards: a stack too large to take out of the queue whole is refused, nothing changed                                |
| N37 | handlers: repoSettings.ts | propose past another's PR                         | repos: propose leaves another's queued PR queued, though its file would lose comments                               |
| N38 | handlers: repoSettings.ts | config view names MergeLoop's PR beside another's | walk: every route answers each kind of caller as the Rust's rule says                                               |
| N39 | handlers: repoSettings.ts | skill view names a PR beside another's            | repos: a view names only MergeLoop's PR: another's from the branch is none                                          |
| N40 | handlers: repoSettings.ts | setup without the skill                           | guards: setup writes the skill only where a commit may: not through a link, a file or a submodule                   |
| N41 | handlers: repoSettings.ts | the label checked against the base                | repos: propose_repo_config: reads as the App, asks whether the user may push, pushes as the App, labels as the user |
| N42 | handlers: repos.ts        | too many listed anyway                            | repos: repos lists only what the caller reads: past 5,000 refused, with no count                                    |
| N43 | handlers: repos.ts        | set_repo by a reader                              | repos: a_github_token_with_admin_turns_a_repo_on                                                                    |
| N44 | handlers: repos.ts        | a revoked token's listing 500                     | **survived**; round 2, guards: a token GitHub no longer takes is 401 at the list too                                |
| N45 | handlers: repoGitHub.ts   | a refused push internal                           | guards: a push GitHub refuses, as a ruleset does, says so: creating or moving the branch                            |
| N46 | handlers: repoSettings.ts | bounds not checked                                | guards: settings past what a config file holds are refused, 422, before GitHub hears                                |

The review's survivors of round 1 (its `mutate.py`, M06 to M44), each since given a test:
M06, a missing branch read as there (`files.test.ts`: a branch's head ... absent is `None`);
M09 and M11, any 422 read as "already exists" (`guards.test.ts` 2, a ruleset's refusal;
`files.test.ts`, "No commits between"); M30, M32, M33, M34, M35, M39, M43 and M44
(`guards.test.ts`, "the scenarios the last mutation pass found untested"). M41, the readable
filter's case: the filter is gone, as the list is now the caller's own (`guards.test.ts` 3,
names in mixed case). M42 is equivalent: `set_repo`'s own `RepoName.parse` cannot refuse what
reaches it, as the API's path schema refuses a slash, or an empty segment, before the handler
runs; `guards.test.ts` shows the 400 a slash gets.

## The repos slice, round 3: one decision of what is MergeLoop's, and refusals before writes

`/tmp/handlers3-author-r3/mutate.py`: each mutant alone, its packages' tests run in order, the
first that fails named. Survivors got a test, then were run again against that test alone.

24 mutants: 22 killed; 2 survived, each a missing test, written, and killed by it alone. Where a
cell names only a package, the script recorded the failing package, not the test. No equivalent.

| ID   | File                      | Mutant                                            | Killed by                                                                                            |
| ---- | ------------------------- | ------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| R01  | github: files.ts          | `ownership` takes another's PR                    | github                                                                                               |
| R02  | github: files.ts          | `ownership` ignores the ledger                    | github: a squash-merged or replayed sibling head, vouched but unrecorded, is not MergeLoop's         |
| R03  | github: files.ts          | `ownership` ignores GitHub's word                 | github                                                                                               |
| R04  | github: files.ts          | any committer vouched                             | github                                                                                               |
| R05  | github: files.ts          | a push not recorded                               | github                                                                                               |
| R06  | github: files.ts          | `objectsAt`: 100 PRs read as all                  | github: `objectsAt` reading exactly 100 PRs fails closed                                             |
| R07  | github: files.ts          | `openPrs`: 100 PRs read as all                    | github                                                                                               |
| R08  | github: files.ts          | a 5xx move read as GitHub's refusal               | github: a 5xx moving the branch is `GitHubFailed`, without its body                                  |
| R09  | github: files.ts          | a moved branch read as refused                    | github                                                                                               |
| R10  | github: files.ts          | a lost reply read as a failure                    | github                                                                                               |
| R11  | github: files.ts          | a 403 creating the branch internal                | github                                                                                               |
| R12  | github: files.ts          | `updatePull` writes a closed PR                   | github                                                                                               |
| R13  | github: files.ts          | `updatePull` writes a retargeted PR               | github                                                                                               |
| R14  | github: files.ts          | no branch check before the PR's write             | github                                                                                               |
| R14b | github: files.ts          | no branch check after the PR's write              | github                                                                                               |
| R15  | handlers: repoSettings.ts | `queue` does not compare the head                 | handlers                                                                                             |
| R16  | handlers: repoSettings.ts | `queue` does not compare the base                 | **survived**; ownership: retargeted after the PR's write, before its label: pushed, not queued       |
| R17  | handlers: repoSettings.ts | a 409 from the check after keeps the label        | **survived**; ownership: a person's PR from the branch, opened as the label went on: label comes off |
| R18  | workspace: Pushes.ts      | the ledger answers for any branch                 | workspace                                                                                            |
| R19  | workspace: Pushes.ts      | the ledger keeps the oldest                       | workspace                                                                                            |
| R20  | github: asUser.ts         | the listing's cap off by one                      | github                                                                                               |
| R21  | auth: caller.ts           | a forbidden admin question 500                    | auth: a forbidden question is 403                                                                    |
| R22  | handlers: repoSettings.ts | propose asks no `ownership` before the push check | handlers                                                                                             |

The review's survivors of round 2, each given a test this round: M03 and B8 (`caller.test.ts`),
M10 and M12 (`files.test.ts`, the create and move outcomes), M23 and M24 (`readable.test.ts`, a
listing GitHub answers wrong), M29, M32 and M40 (`ownership.test.ts`, the review's survivors).

## The repos slice, round 4: which repository `set_repo` writes, and nothing of GitHub's shown

`/tmp/handlers3-author-r4/mutate.py`: each mutant alone. It runs auth's or github's tests, then
the handlers' files that cover `set_repo` and GitHub's text (`repoIdentity`, `repoFailureBody`,
`guards`, `repos`, `ownership`, `walk`), and names the first test that fails.

13 mutants: 8 killed at once; 5 survived. Each survivor was a missing test; the tests were
written, and each mutant is killed on the rerun. One mutant is equivalent and was not run:
`set_repo` taking the installation from the path rather than from `repoAdminNow`'s answer,
which the check guarantees are the same.

| id  | where                     | mutant                                   | killed by                                                                                          |
| --- | ------------------------- | ---------------------------------------- | -------------------------------------------------------------------------------------------------- |
| I01 | auth: caller.ts           | the installation now not compared        | auth: an admin check for a write names GitHub's repository now, in the installation holding it now |
| I02 | auth: caller.ts           | the installation asked of the asked name | auth: the same                                                                                     |
| I03 | auth: caller.ts           | the asked name returned, not GitHub's    | **survived**; auth: the same, its rename                                                           |
| I04 | auth: caller.ts           | admin not required                       | auth: an admin check for a write asks GitHub now, with the caller's own token                      |
| I05 | auth: caller.ts           | the installation from the cache          | **survived**; auth: the same, moved under the same name                                            |
| I06 | auth: caller.ts           | a forbidden question 500                 | auth: an admin check for a write: a token GitHub stops taking, or forbids the question             |
| I07 | github: asUser.ts         | an answer without an id taken            | **survived**; auth: the same, an answer without its id                                             |
| I08 | github: asUser.ts         | push read as admin                       | auth: an admin check for a write asks GitHub now                                                   |
| I09 | handlers: repoGitHub.ts   | GitHub's text in the 502                 | walk; repos: update's rewrite GitHub refuses is 502, saying what failed; repoFailureBody           |
| I10 | handlers: repoGitHub.ts   | every failure a 502                      | **survived**; repos: update's push GitHub refuses stays 409: only a failure is 502                 |
| I11 | handlers: repoGitHub.ts   | GitHub's word in the 409                 | guards: a push GitHub refuses ... not in its words; walk                                           |
| I12 | handlers: repoSettings.ts | the skill's step named as the settings'  | walk: "settings.updateRepo/skillFails"                                                             |
| I13 | handlers: repos.ts        | the asked name written                   | **survived**; repos: set_repo writes a renamed repo's row under the name GitHub gives it now       |
