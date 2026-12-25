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

## The model providers: the key check and ChatGPT's device sign-in

`/tmp/providers-author/mutate.py`: each mutant alone, `vitest run --bail 1` over
`providers.test.ts`, `providerRoutes.test.ts`, `walk.test.ts`, the sweeps' `fixtures*.test.ts`,
`settings.test.ts` and `rust.test.ts`, the first failing test named, the source restored.

61 mutants: 58 killed, 2 equivalent (below), 1 control. The first run left 11 survivors besides
the control. Each was a missing test until shown otherwise, and nine got one and were killed on the
rerun: P24, W15, W16 and W17 (new Rust fixture cases), W1, W2 and W7 (`providers.test.ts`), S3
(`beforeAnswer` on the fake: another tab's login lands before this tab's exchange is refused), and
S4 (a poll at the very second the code expires, still within the interval). S4 first looked
equivalent, since the provider checks expiry too, but a pending poll two seconds before expiry puts
the next ask past it, and the mutant answered the view there. Two mutants were redone before the
rerun: P27's pattern had stopped matching, and S9's first form was a syntax error, so its kill
proved nothing; it is now `Effect.interruptible(`.

| ID  | File            | Mutant                                       | Killed by                                                                                                               |
| --- | --------------- | -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| P1  | Providers.ts    | Anthropic's check without ?limit=1           | providers: 1. the same requests as the Rust's > check anthropic: taken                                                  |
| P2  | Providers.ts    | another anthropic-version                    | providers: 1. the same requests as the Rust's > check anthropic: taken                                                  |
| P3  | Providers.ts    | OpenAI's key as x-api-key                    | providers: 1. the same requests as the Rust's > check openai: taken                                                     |
| P4  | Providers.ts    | only 200 takes a key                         | providers: 1. the same requests as the Rust's > check anthropic: taken, any body                                        |
| P5  | Providers.ts    | a 403 is no refusal                          | providers: 1. the same requests as the Rust's > check anthropic: refused 403                                            |
| P6  | Providers.ts    | the key's message not cut                    | providers: 1. the same requests as the Rust's > check openai: refused, the message echoing the key                      |
| P7  | Providers.ts    | another word for no message                  | providers: 1. the same requests as the Rust's > check anthropic: refused, no JSON                                       |
| P8  | Providers.ts    | any key sent                                 | providers: 3. the provider down is not the provider saying no > a 401 and a 403 are the provider saying no; a key no …  |
| P9  | Providers.ts    | another default interval                     | providers: 1. the same requests as the Rust's > start: no interval                                                      |
| P10 | Providers.ts    | the interval not trimmed                     | providers: 1. the same requests as the Rust's > start: usercode, padded interval                                        |
| P11 | Providers.ts    | both codes taken                             | providers: 1. the same requests as the Rust's > start: both codes                                                       |
| P12 | Providers.ts    | a code a second shorter                      | providers: 1. the same requests as the Rust's > start: a code                                                           |
| P13 | Providers.ts    | expired a second late                        | providers: 5. polling is bounded and honest about time > an expired sign-in is told so, and nothing is asked            |
| P14 | Providers.ts    | a 404 not pending                            | providers: 1. the same requests as the Rust's > poll: pending 404                                                       |
| P15 | Providers.ts    | a 429 no slow-down                           | providers: 1. the same requests as the Rust's > poll: limited 429                                                       |
| P16 | Providers.ts    | the code's 5xx ends the sign-in              | providers: 4. a poll says whether OpenAI decided anything > the code's poll down: transient { modes: [Object] }         |
| P17 | Providers.ts    | the exchange's 429 ends the sign-in          | providers: 4. a poll says whether OpenAI decided anything > the exchange limited: transient { signIn: 'entered', …(1) } |
| P18 | Providers.ts    | another redirect_uri                         | providers: 1. the same requests as the Rust's > poll: done                                                              |
| P19 | Providers.ts    | the exchange's code not cut                  | providers: 1. the same requests as the Rust's > poll: token refused, echoing the grant                                  |
| P20 | Providers.ts    | the account from the access token first      | providers: 1. the same requests as the Rust's > poll: done                                                              |
| P21 | Providers.ts    | no email as empty                            | providers: 1. the same requests as the Rust's > poll: done, no ID token                                                 |
| P22 | Providers.ts    | the hint the account                         | providers: 1. the same requests as the Rust's > poll: done                                                              |
| P23 | Providers.ts    | padding not stripped                         | providers: 1. the same requests as the Rust's > poll: access token's payload padded                                     |
| P24 | Providers.ts    | a refresh token of another type let through  | providers: 1. the same requests as the Rust's > poll: refresh token not a string                                        |
| P25 | Providers.ts    | a timeout not said                           | providers: 3. the provider down is not the provider saying no > no answer in 15 seconds: a failure, never `Invalid`     |
| P26 | Providers.ts    | a bad ID token passed over                   | providers: 1. the same requests as the Rust's > poll: id token not a JWT                                                |
| P27 | Providers.ts    | unreached is a refusal                       | providers: 4. a poll says whether OpenAI decided anything > the code's poll lost: transient { modes: [Object] }         |
| W1  | providerWire.ts | no host check                                | providers: 9. only the hosts it must > a request off the list dies before the client sees it                            |
| W2  | providerWire.ts | fetch follows redirects                      | providers: 9. only the hosts it must > fetch is told never to follow a redirect                                         |
| W3  | providerWire.ts | trace headers sent                           | providers: 1. the same requests as the Rust's > check anthropic: taken                                                  |
| W4  | providerWire.ts | headers in spans                             | providers: 2. a key or token never leaves > no span holds a key, a device's id or a token, whatever headers tracing a…  |
| W5  | providerWire.ts | a 30s timeout                                | walk: the walk > every route answers each kind of caller as the Rust's rule says                                        |
| W6  | providerWire.ts | no cap on the body                           | providers: 3. the provider down is not the provider saying no > a body past the cap reads as one that does not parse    |
| W7  | providerWire.ts | a body not UTF-8 read anyway                 | providers: 3. the provider down is not the provider saying no > a body not UTF-8 reads as one that does not parse       |
| W8  | providerWire.ts | JSON keys unsorted                           | **equivalent** (below)                                                                                                  |
| W9  | providerWire.ts | no accept header                             | providers: 1. the same requests as the Rust's > check anthropic: taken                                                  |
| W10 | providerWire.ts | an unknown status unnamed                    | providers: 1. the same requests as the Rust's > check anthropic: 599                                                    |
| W11 | providerWire.ts | runs of 7 cut                                | providers: 2. a key or token never leaves > a cut leaves no six characters of a secret, and keeps the message within …  |
| W12 | providerWire.ts | the message not cut to length                | providers: 2. a key or token never leaves > a cut leaves no six characters of a secret, and keeps the message within …  |
| W13 | providerWire.ts | no plus in a u64                             | providers: 1. the same requests as the Rust's > start: interval with a plus                                             |
| W14 | providerWire.ts | no u64 bound                                 | providers: 1. the same requests as the Rust's > start: interval past u64                                                |
| W15 | providerWire.ts | base64 not canonical                         | providers: 1. the same requests as the Rust's > poll: access token's last symbol with bits past its bytes               |
| W16 | providerWire.ts | JavaScript's trim                            | providers: 1. the same requests as the Rust's > start: interval after a next-line                                       |
| W17 | providerWire.ts | as_u64 by value                              | providers: 1. the same requests as the Rust's > poll: expiry written as a fraction                                      |
| W18 | providerWire.ts | base64 of any alphabet                       | providers: 1. the same requests as the Rust's > poll: access token's payload not base64                                 |
| W19 | providerWire.ts | a missing field not null                     | **equivalent** (below)                                                                                                  |
| S1  | settings.ts     | no finished check first                      | walk: the walk > every route answers each kind of caller as the Rust's rule says                                        |
| S2  | settings.ts     | a login of the very start not finished       | providerRoutes: 4. the routes that call a provider, cut between any two calls > leave, once sent again, one login or …  |
| S3  | settings.ts     | no finished check after a refusal            | providerRoutes: 4. two tabs, a client gone > the exchange refused once another tab stored the login: this tab is told…  |
| S4  | settings.ts     | expired a second late                        | providerRoutes: 5. expiry before the interval > asked at the very second the code expires, within the interval: expired |
| S5  | settings.ts     | no interval                                  | providerRoutes: 5. the interval, on the request's one clock > pending, then asked again only once the interval has pa…  |
| S6  | settings.ts     | pending keeps no next ask                    | providerRoutes: 5. the interval, on the request's one clock > pending, then asked again only once the interval has pa…  |
| S7  | settings.ts     | slow-down keeps the interval                 | providerRoutes: 5. the interval, on the request's one clock > slowed down: the next ask waits the longer interval       |
| S8  | settings.ts     | down ends the sign-in                        | walk: the walk > every route answers each kind of caller as the Rust's rule says                                        |
| S9  | settings.ts     | a client gone stops the exchange             | providerRoutes: 4. two tabs, a client gone > a client gone during the exchange: the tokens OpenAI issued are still st…  |
| S10 | settings.ts     | the sign-in removed before the login written | settings: a write is one store call, repeatable > the two writes of a poll and of a removal, as their handlers say      |
| S11 | settings.ts     | the finished sign-in kept                    | settings: a write is one store call, repeatable > the two writes of a poll and of a removal, as their handlers say      |
| S12 | settings.ts     | an expired sign-in kept                      | walk: the walk > every route answers each kind of caller as the Rust's rule says                                        |
| S13 | settings.ts     | the interval a second long                   | providerRoutes: 5. the interval, on the request's one clock > pending, then asked again only once the interval has pa…  |
| S14 | settings.ts     | slow-down's next ask at the old interval     | providerRoutes: 5. the interval, on the request's one clock > slowed down: the next ask waits the longer interval       |
| C0  | settings.ts     | control: a no-op                             | control: survives by construction                                                                                       |

Equivalent:

- W8 (`withJson` sends keys in the order given, not sorted): both callers build their bodies with
  keys already in order (`client_id`; `device_auth_id`, `user_code`), so every byte sent is the
  same. The sort stays because serde_json without `preserve_order` sorts, and a new body must too.
- W19 (`at` without its early `return null` for an absent key): the next step's object check
  returns `null` for `undefined`, and the last step's `cur ?? null` does, so every path gives
  `null` either way.

## The model providers, round 2: a sign-in finished by its own code, written over what it read

41 mutants (`/tmp/providers-author-r2/mutate2.py`), each alone, against the handlers suites that
guard the change (`providers`, `signIn`, `settings`, `providerRoutes`, `rust`, `walk`, `fixtures`),
and the vault's and the workspace's suites for the vault's two new writes. 36 killed at once, 4
survived, and the control C0 survived by construction.

| id  | file            | mutant                                          | killed by                                                                                            |
| --- | --------------- | ----------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| R1  | providerWire.ts | any scheme on the list                          | providers: 9. only the hosts it must > plain http is off the list                                    |
| R2  | providerWire.ts | a user in the URL let through                   | providers: 9. only the hosts it must > a user alone is off the list                                  |
| R3  | providerWire.ts | a password in the URL let through               | providers: 9. only the hosts it must > a password alone is off the list (added)                      |
| R4  | providerWire.ts | any port                                        | providers: 9. only the hosts it must > another port is off the list                                  |
| R5  | providerWire.ts | a trailing dot let through                      | providers: 9. only the hosts it must > a trailing dot is off the list                                |
| R6  | providerWire.ts | a malformed URL throws                          | providers: 9. only the hosts it must > not a URL is off the list                                     |
| R7  | providerWire.ts | a span of each request                          | providers: 1. the same requests as the Rust's > check anthropic: taken                               |
| R8  | providerWire.ts | a byte-order mark dropped                       | providers: 1. the same requests as the Rust's > start: a byte-order mark before the answer           |
| R9  | providerWire.ts | an interval past 2^53 - 1 read                  | providers: 1. the same requests as the Rust's > start: interval u64's most                           |
| R10 | providerWire.ts | any code passed on                              | providers: 1. the same requests as the Rust's > poll: token refused, echoing the grant               |
| R11 | providerWire.ts | no code passed on                               | providers: 1. the same requests as the Rust's > check anthropic: refused, as Anthropic answers       |
| R12 | Providers.ts    | an expiry past 2^53 - 1 read                    | providers: 1. the same requests as the Rust's > poll: expiry 2^53                                    |
| R13 | Providers.ts    | base64 of a lone symbol's length                | providers: 1. the same requests as the Rust's > poll: access token's payload a lone symbol long      |
| R14 | Providers.ts    | no key length cap                               | providers: 3. > a key no provider issues is refused unsent                                           |
| R15 | Providers.ts    | control characters in a key                     | providers: 3. > a key no provider issues is refused unsent                                           |
| R16 | Providers.ts    | Anthropic's error type not read                 | providers: 1. the same requests as the Rust's > check anthropic: refused, as Anthropic answers       |
| R17 | Providers.ts    | no interval floor                               | providers: 1. the same requests as the Rust's > start: interval zero                                 |
| R18 | Providers.ts    | no interval ceiling                             | providers: 1. the same requests as the Rust's > start: interval 61                                   |
| R19 | Providers.ts    | a 429 to the poll ends the sign-in              | providers: 1. the same requests as the Rust's > poll: limited 429                                    |
| R20 | Providers.ts    | the exchange's 429 ends the sign-in             | providers: 4. a poll says whether OpenAI decided anything > the exchange limited: transient          |
| R21 | Providers.ts    | an id token not a string let through            | providers: 1. the same requests as the Rust's > poll: id token not a string                          |
| R22 | Providers.ts    | a request off the list transient                | **removed** (below)                                                                                  |
| R23 | settings.ts     | the poll removes whatever sign-in is there      | settings: the settings refusals, as the Rust's > a poll OpenAI refuses ends the sign-in              |
| R24 | settings.ts     | the login written whatever is there             | signIn: a poll changes or removes only the sign-in it read > exchanged while another tab signed out  |
| R25 | settings.ts     | a client gone does not stop the first ask       | signIn: a client gone stops all but the exchange and its write > gone while OpenAI has yet to answer |
| R26 | settings.ts     | a client gone stops the exchange                | providerRoutes: 4. two tabs, a client gone > a client gone during the exchange                       |
| R27 | settings.ts     | any stored page linked                          | signIn: what a stored sign-in says > a page off OpenAI's sign-in is not linked                       |
| R28 | settings.ts     | a lookalike host linked                         | signIn: what a stored sign-in says > a page off OpenAI's sign-in is not linked                       |
| R29 | settings.ts     | the device's id as its hint                     | signIn: what a stored sign-in says > a started sign-in's hint is its code                            |
| R30 | settings.ts     | the parse error quoting the row                 | **equivalent** (below)                                                                               |
| R31 | settings.ts     | a sign-in gone by the write: answered as stored | signIn: a poll changes or removes only the sign-in it read > exchanged while another tab signed out  |
| R32 | settings.ts     | no log of a login added                         | signIn: what a stored sign-in says > a login stored is logged, without its tokens                    |
| R33 | settings.ts     | expired a second late                           | **removed** (below)                                                                                  |
| R34 | settings.ts     | OpenAI down ends the sign-in                    | fixtures: the caller walk, with auth's port swapped > rejects a port that does nothing               |
| R35 | vault memory    | deleteIf of any nonce                           | vault: Writes of what was read > deleteIf and setWithHintReplacing act only on the secret as read    |
| R36 | vault memory    | putReplacing of any nonce                       | vault: Writes of what was read > deleteIf and setWithHintReplacing act only on the secret as read    |
| R37 | vault memory    | putReplacing keeps the replaced                 | vault: Writes of what was read > deleteIf and setWithHintReplacing act only on the secret as read    |
| R38 | Secrets.ts (D1) | deleteIf of any nonce                           | workspace: SecretRows on the workspace database > deleteIfAndPutReplacingActOnlyOnTheRowRead         |
| R39 | Secrets.ts (D1) | putReplacing writes over any nonce              | workspace: SecretRows on the workspace database > deleteIfAndPutReplacingActOnlyOnTheRowRead         |
| R40 | Secrets.ts (D1) | putReplacing deletes any nonce                  | workspace: SecretRows on the workspace database > deleteIfAndPutReplacingActOnlyOnTheRowRead         |
| C0  | settings.ts     | control: a no-op                                | control: survives by construction                                                                    |

Survivors:

- R3: the off-list cases had a user and a password, and a user alone, but no password alone. Added.
- R22: every request is to a fixed host on the list, so no route can meet `send`'s refusal of one
  off it, and whether `unreached` called it transient was untestable through a route. The special
  case is removed; `send`'s refusal stays, tested on its own (R1-R6).
- R33: `pollChatgptLogin` checked expiry, and so does `pollChatGpt` before it asks, as the Rust's
  `poll` does; the route's check, which the Rust lacks, could not differ in what a route did. It is
  removed: past expiry, the provider fails unasked, and the route removes the sign-in read, 422.
- R30 (the review's M37): Effect 4.2.1's `SchemaError` quotes no input, not for JSON that does
  not parse, a key missing, nor a value of the wrong type; even `JSON.stringify` of the error holds
  none of it (probed with a planted device id in seven row shapes). The test now plants two shapes,
  cut short and short of a field, and stays as a tripwire for an Effect that starts quoting.

Wrong implementations, each wrong in one rule this round changed, in `fixtures/ports.ts` and run
by `fixturesProviders.test.ts` against the sign-in tests of the rule they break:

- `forgetsWhateverIsThere` (`deleteIf` as a plain delete): fails "denied, while another tab
  started a sign-in: the new one is kept".
- `signsInWhateverIsThere` (`setWithHintReplacing` as a write and a delete): fails "the code
  exchanged while another tab signed out" and "the code exchanged while another tab started
  again".
- `holdsTheWholePoll` (the first ask uninterruptible too): fails "gone while OpenAI has yet to
  answer whether the code was entered: stops at once".
- `storesLoginTwice`, from round 1, now also fails the walk (8 vault calls, past 6).

The review's wrong implementations:

- W2 (redacts the raw key, not its URL-encoded form): no redaction is left to get wrong, since no
  provider text is passed on. Its analog, the provider's message passed on with the raw key cut
  out, fails 20 providers tests, among them "a provider that echoes the key, in any case or
  encoding: none of it is passed on".
- W8 (a trailing-dot host accepted): R5, killed by "a trailing dot is off the list".

## The model providers, round 3: one meaning for a write in place, and no login lost to a race

39 mutants of this round's change (`/tmp/providers-author-r3/mutate3.py`), each alone, against
the vault's suite, the workspace's `secretWrites` and `secrets`, and the handlers' sign-in, key and
route suites, quick ones first with `--bail 1`. All 39 killed; the control C0 survived.

| id  | file            | mutant                                   | killed by                                                                         |
| --- | --------------- | ---------------------------------------- | --------------------------------------------------------------------------------- |
| V1  | SecretRows.ts   | memory deleteIf: any scope               | secretWrites: in memory: deleteIf, a scope no row can have                        |
| V2  | SecretRows.ts   | memory putReplacing: no size check       | secretWrites: in memory: putReplacing, a hint a byte past its cap                 |
| V3  | SecretRows.ts   | memory: no hint cap                      | secretWrites: in memory: putReplacing, a hint a byte past its cap                 |
| V4  | SecretRows.ts   | memory putReplacing: any scope           | secretWrites: in memory: putReplacing, a scope no row can have                    |
| V5  | SecretRows.ts   | memory putReplacing: the replaced kept   | vault: Writes of what was read > deleteIf and setWithHintReplacing act only on …  |
| V6  | SecretRows.ts   | memory: no row limit                     | secretWrites: in memory: putReplacing, a row past the row limit                   |
| D1  | Secrets.ts (D1) | putReplacing: any workspace's row        | secrets: deleteIfAndPutReplacingActOnlyOnTheRowRead                               |
| D2  | Secrets.ts (D1) | `UPDATE` without `OR REPLACE`            | secretWrites: on the workspace database: putReplacing another name, over a row …  |
| D3  | Secrets.ts (D1) | putReplacing: updated_at not moved       | secretWrites: on the workspace database: putReplacing another name, … as read     |
| D4  | Secrets.ts (D1) | putReplacing: the hint not written       | secretWrites: on the workspace database: putReplacing another name, … as read     |
| D5  | Secrets.ts (D1) | putReplacing: no size check              | secretWrites: on the workspace database: putReplacing, a hint a byte past its cap |
| D6  | Secrets.ts (D1) | deleteIf: any name                       | secretWrites: on the workspace database: deleteIf, another name of that version   |
| D7  | Secrets.ts (D1) | putReplacing: any version                | secrets: deleteIfAndPutReplacingActOnlyOnTheRowRead                               |
| H1  | providerWire.ts | a URL the parser tidies let through      | providers: 9. > an empty user is off the list                                     |
| H2  | Providers.ts    | any user code kept                       | signInBounds: longer than any code: 502, nothing kept                             |
| H3  | Providers.ts    | an empty user code kept                  | signInBounds: empty: 502, nothing kept                                            |
| H4  | Providers.ts    | a 65-character user code kept            | signInBounds: longer than any code: 502, nothing kept                             |
| H5  | Providers.ts    | a space in a user code                   | signInBounds: with a space: 502, nothing kept                                     |
| H6  | Providers.ts    | a control or format character in a hint  | signInBounds: an email with a NUL                                                 |
| H7  | Providers.ts    | a hint not well-formed                   | signInBounds: an email with a lone surrogate                                      |
| H8  | Providers.ts    | a 255-character hint                     | signInBounds: an email of 255 characters                                          |
| H9  | Providers.ts    | an empty hint                            | signInBounds: an empty email                                                      |
| H10 | Providers.ts    | the hint as claimed                      | signInBounds: an email past the hint's cap                                        |
| H11 | Providers.ts    | a key one past the cap sent              | providers: 3. > a key no provider issues is refused unsent                        |
| H12 | Providers.ts    | a long key blamed on the provider        | providers: 3. > a key no provider issues is refused unsent                        |
| H13 | settings.ts     | a key no provider was asked about stored | providerRoutes: 3. a key no provider could have issued is refused as ours         |
| H14 | Providers.ts    | a 429 not told                           | signIn: a 429 to a poll > the answer's interval is longer than the one given      |
| H15 | settings.ts     | a 429 asks no longer wait                | signIn: a 429 to a poll > the answer's interval is longer than the one given      |
| S1  | settings.ts     | an expired sign-in shown                 | settings: a poll OpenAI refuses ends the sign-in, kept as expired, 422            |
| S2  | settings.ts     | shown in its last second                 | settings: a poll OpenAI refuses ends the sign-in, kept as expired, 422            |
| S3  | settings.ts     | a refusal leaves the sign-in under way   | settings: a poll OpenAI refuses ends the sign-in, kept as expired, 422            |
| S4  | settings.ts     | a refusal removes the sign-in            | settings: a poll OpenAI refuses ends the sign-in, kept as expired, 422            |
| S5  | settings.ts     | no second look                           | signIn: another tab refused the spent code before this tab wrote                  |
| S6  | settings.ts     | the second look writes over any sign-in  | signIn: the code exchanged while another tab started again                        |
| S7  | settings.ts     | an expired sign-in written again         | signIn: the code expired: 422, nothing asked or written                           |
| S8  | settings.ts     | ended a second late                      | settings: a poll OpenAI refuses ends the sign-in, kept as expired, 422            |
| S9  | settings.ts     | sign-out deletes the login first         | settings: the one write of a poll and the two of a removal                        |
| S10 | settings.ts     | every not-yet asks a longer wait         | signIn: a 429 to a poll > not yet without a 429: the interval as given            |
| S11 | settings.ts     | the longer wait dropped                  | signIn: a 429 to a poll > the answer's interval is longer than the one given      |
| C0  | settings.ts     | control: a no-op                         | control: survives by construction                                                 |

The re-check's survivors, written again as it wrote them and run against the tests added for them:
all killed. V02 (memory `deleteIf` true for no row) and V05 (memory `putReplacing` writing with no
row replaced) by `secretWrites`'s "no row there" and "the replaced not there"; V08 (a read's
version the row's own bytes) by vault's "a read's version is its own"; V11 (the hint dropped) by
`secretWrites`'s "setWithHintReplacing over both implementations"; W02, W03 and W05 by the
allowlist tables in providers ("the error codes passed on, each of them"); W08 by "an interval at
the most a number holds exactly". Its D07, D02, D11 and D06 were of the batch `putReplacing` this
round replaced; the same rules on the one statement are D1, D6, D3 and D5 above.

Wrong implementations, each wrong in one rule this round made, in `fixtures/ports.ts`, run by
`fixturesProviders.test.ts` against every sign-in test: those named must fail, and every other passes.

- `forgetsOnRefusal` (a refusal removes the sign-in it read, as the Rust's): fails "another tab
  refused the spent code before this tab wrote" and "OpenAI said no: 422, the sign-in kept".
- `looksOnce` (a write that finds the row changed gives up): fails "another tab refused the spent
  code before this tab wrote" and "the sign-in re-sealed during the exchange".
- `noSlowerOn429` (a 429 is not yet, nothing more): fails "the answer's interval is longer".

Round 2's `forgetsWhateverIsThere` is gone: the poll no longer calls `deleteIf`, so it changed
nothing. `signsInWhateverIsThere` now also fails four tests of this round's rules, named there.
`storesLoginTwice` is caught by the cut walk; the walk's count no longer flags it, as a poll may
now make 8 vault calls.

## The Stripe slice: checkout, the portal, Stripe's webhook, the seat sync

`/tmp/stripe-author/mutate.py`: each mutant alone, the suites run in order (`stripeRust`, `stripe`,
`stripeLedger`, `history`, `walk`, the billing and webhook halves of `fixtures`), `--bail 1`, the
first failing test named, the source restored. Survivors got a test, then were run again.

52 mutants: 46 killed on the first run, 1 control, 5 survived, each a missing test, written, and
killed by it on the rerun. No equivalent. S3 first looked equivalent: Effect's `fromEnv` already reads
`""` as unset. The Worker's provider (Alchemy's `Workers/ConfigProvider.ts`) keeps empty strings,
so the rule matters there, and its test now reads the bindings as the Worker does.

| ID  | File                       | Mutant                                        | Killed by                                                                                       |
| --- | -------------------------- | --------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| W1  | handlers: StripeWire.ts    | checkout form: two fields swapped             | stripeRust: each call's method, path, form's bytes and headers                                  |
| W2  | handlers: StripeWire.ts    | a trial without `payment_method_collection`   | stripeRust: each call's method, path, form's bytes and headers                                  |
| W3  | handlers: StripeWire.ts    | the customer first                            | stripeRust: each call's method, path, form's bytes and headers                                  |
| W4  | handlers: StripeWire.ts    | proration on an equal quantity                | stripeRust: each call's method, path, form's bytes and headers                                  |
| W5  | handlers: StripeWire.ts    | a space as %20                                | stripeRust: each call's method, path, form's bytes and headers                                  |
| W6  | handlers: StripeWire.ts    | `3.0` read as an integer                      | stripeRust: each call's method, path, form's bytes and headers                                  |
| W7  | handlers: StripeWire.ts    | quantity not cut to u32                       | stripeRust: reads a subscription out of Stripe's answer as the Rust reads it, integers whole    |
| W8  | handlers: StripeWire.ts    | `-0` an integer                               | stripeRust: reads a subscription out of Stripe's answer as the Rust reads it, integers whole    |
| W9  | handlers: StripeWire.ts    | an installation id trimmed                    | stripeRust: reads a subscription out of Stripe's answer as the Rust reads it, integers whole    |
| W10 | handlers: StripeWire.ts    | the first `t` kept                            | stripeRust: on every header the Rust was asked about                                            |
| W11 | handlers: StripeWire.ts    | a bad `t` does not unset                      | stripeRust: on every header the Rust was asked about                                            |
| W12 | handlers: StripeWire.ts    | hex in lower case only                        | stripeRust: on every header the Rust was asked about                                            |
| W13 | handlers: StripeWire.ts    | tolerance one second short                    | stripeRust: on every header the Rust was asked about                                            |
| W14 | handlers: StripeWire.ts    | comparison exits at the first difference      | stripe: compares every byte, wherever two signatures first differ                               |
| W15 | handlers: StripeWire.ts    | only the last signature counts                | stripeRust: on every header the Rust was asked about                                            |
| W16 | handlers: StripeWire.ts    | no `no message`                               | stripeRust: each call's result, or its failure in the Rust's words                              |
| W17 | handlers: StripeWire.ts    | unknown status unnamed                        | stripeRust: each call's result, or its failure in the Rust's words                              |
| W18 | handlers: StripeWire.ts    | no `.` after the time                         | stripeRust: on every header the Rust was asked about                                            |
| H1  | handlers: StripeHttp.ts    | no idempotency key                            | stripeRust: each call's method, path, form's bytes and headers                                  |
| H2  | handlers: StripeHttp.ts    | a 4xx retried                                 | stripe: not in an answer, a tool's result or a log line, even where Stripe echoes them          |
| H3  | handlers: StripeHttp.ts    | a 5xx not retried                             | stripe: a 5xx, a 429, a 409, no answer: sent again, with the same key                           |
| H4  | handlers: StripeHttp.ts    | Stripe-Should-Retry ignored                   | stripe: a 4xx is Stripe's answer: sent once, and not `down`                                     |
| H5  | handlers: StripeHttp.ts    | no secret struck out                          | stripe: not in an answer, a tool's result or a log line, even where Stripe echoes them          |
| H6  | handlers: StripeHttp.ts    | the call budget ignored                       | **survived**; stripe: a budget spent: the next call sends nothing, and fails `down`             |
| H7  | handlers: StripeHttp.ts    | attempts unbounded                            | stripe: cut before or after Stripe takes any of its calls, and sent again: one session open     |
| H8  | handlers: StripeHttp.ts    | no attempt timeout                            | stripe: a 5xx, a 429, a 409, no answer: sent again, with the same key                           |
| H9  | handlers: StripeHttp.ts    | no `accept`                                   | stripeRust: each call's method, path, form's bytes and headers                                  |
| H10 | handlers: StripeHttp.ts    | a 2xx unread not retried                      | **survived**; stripe: a 2xx garbled on the way: sent again under its key                        |
| S1  | handlers: Stripe.ts        | trial end not in milliseconds                 | **survived**; stripe: a trial's end is stored in the store's milliseconds                       |
| S2  | handlers: Stripe.ts        | an installation past 2^53 taken               | stripe: a subscription is MergeLoop's only by an installation its metadata names                |
| S3  | handlers: Stripe.ts        | an empty webhook secret set                   | **survived**; stripe: an empty binding is unset, under the Worker's own provider                |
| B1  | handlers: billing.ts       | a fresh attempt of another form reused        | stripe: a checkout sent again is the same session at Stripe, its URL the same                   |
| B2  | handlers: billing.ts       | the last attempt not retired                  | stripe: a checkout sent again is the same session at Stripe, its URL the same                   |
| B3  | handlers: billing.ts       | an open session left open                     | stripe: a checkout sent again is the same session at Stripe, its URL the same                   |
| B4  | handlers: billing.ts       | a completed session always refuses            | stripe: a subscription ended: its completed session does not stop a new checkout                |
| B5  | handlers: billing.ts       | a refused attempt kept                        | stripe: a 5xx Stripe keeps under the key: the next checkout gets a key of its own               |
| B6  | handlers: billing.ts       | a lost attempt dropped                        | stripe: cut before or after Stripe takes any of its calls, and sent again: one session open     |
| B7  | handlers: billing.ts       | the session never recorded                    | stripe: an attempt a day old is not sent again: its session expires, a new one opens            |
| B8  | handlers: billing.ts       | the webhook does not read again               | stripe: Stripe changing while a delivery writes: what is stored is Stripe's last word           |
| B9  | handlers: billing.ts       | kept changing taken as done                   | stripe: Stripe changing while a delivery writes: what is stored is Stripe's last word           |
| B10 | handlers: billing.ts       | a quantity change not seen                    | stripe: Stripe changing while a delivery writes: what is stored is Stripe's last word           |
| B11 | handlers: billing.ts       | seats set from the store, unread              | stripe: seats: set once, prorated once, though the sync is cut after Stripe took it             |
| B12 | handlers: billing.ts       | no hold                                       | stripe: seats: one sync at a time; one Stripe has ended is stored as ended, not billed          |
| B13 | handlers: billing.ts       | an ended subscription not stored              | stripe: seats: one sync at a time; one Stripe has ended is stored as ended, not billed          |
| B14 | handlers: billing.ts       | a second trial                                | history: checkout and the portal check what the Rust's check, then ask Stripe                   |
| B15 | handlers: billing.ts       | a subscription of another installation billed | **survived**; stripe: seats: a subscription Stripe says is another installation's is not billed |
| B16 | handlers: billing.ts       | a lost session never asked for                | stripe: cut before or after Stripe takes any of its calls, and sent again: one session open     |
| L1  | workspace: StripeLedger.ts | any attempt replaced                          | stripeLedger: an attempt replaces only the one its request read                                 |
| L2  | workspace: StripeLedger.ts | a session settled on any attempt              | stripeLedger: a checkout attempt is the workspace's own, and settles with its session           |
| L3  | workspace: StripeLedger.ts | any attempt dropped                           | stripeLedger: a checkout attempt is the workspace's own, and settles with its session           |
| L4  | workspace: StripeLedger.ts | a held sync taken                             | stripe: seats: one sync at a time; one Stripe has ended is stored as ended, not billed          |
| C0  | handlers: billing.ts       | control: a no-op                              | control: survives by construction                                                               |

## The Stripe slice, round 2: Stripe asked at each decision, the ledger only the customer

`/tmp/stripe-author-r2/mutate.py`: each mutant alone, the suites in order (`stripeAttacks`, `stripe`,
`stripeFixtures`, `stripeRust`, `stripeLedger`, `history`, `walk`, the billing and webhook halves of
`fixtures`), `--bail 1`, the first failing test named, the source restored. Survivors got a test, then
were run again against it.

48 mutants of this round's code and a control: 27 killed on their first run; 21 survived,
each a missing test but N39, written, and killed by it on the rerun. N39 is equivalent (its row
says why). Writing the survivors' tests found one bug, fixed in the same commit: a create that met a 409
(a request of the same key still running) moved to the next round's key, so two sessions could open;
now the key moves only past a 5xx Stripe answered (N49).

The review's 13 surviving mutants that still have code to mutate, at the code as it is now: all
killed. M30 to M32 mutated the checkout ledger's windows, which are gone; M41 (the release dropped) is
N29 here.

| ID  | File                       | Mutant                                           | Killed by                                                                                                                                                      |
| --- | -------------------------- | ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| N01 | handlers: billing.ts       | the recorded customer not used                   | history: checkout and the portal check what the Rust's check, then ask Stripe                                                                                  |
| N02 | handlers: billing.ts       | a customer made, not recorded                    | stripe: Stripe forgetting its keys changes nothing: the next checkout reads Stripe                                                                             |
| N03 | handlers: billing.ts       | Stripe's subscriptions not asked before          | **survived**; stripe: a customer Stripe bills already: refused before any session is made                                                                      |
| N04 | handlers: billing.ts       | the stored subscription's customer not asked     | history: checkout and the portal check what the Rust's check, then ask Stripe                                                                                  |
| N05 | handlers: billing.ts       | a trial though Stripe had one                    | **survived**; stripe: no trial for a customer Stripe has had a subscription of, though the store has none                                                      |
| N06 | handlers: billing.ts       | no form mark on a session                        | stripe: a checkout sent again is the same session at Stripe, its URL the same                                                                                  |
| N07 | handlers: billing.ts       | an open session of another form handed back      | stripe: a checkout sent again is the same session at Stripe, its URL the same                                                                                  |
| N08 | handlers: billing.ts       | other open sessions not expired                  | stripeAttacks: two clicks at once, the first slow at Stripe: one session                                                                                       |
| N09 | handlers: billing.ts       | a key of the request's own                       | stripe: two checkouts of different forms at once, the first slow: one session open                                                                             |
| N10 | handlers: billing.ts       | a key without its round                          | **survived**; stripe: a 500 Stripe keeps under the key, nothing made: the next round's key makes one                                                           |
| N11 | handlers: billing.ts       | another's session not read again                 | **survived**; stripe: a key another request used for another form: the sessions read again, one made                                                           |
| N12 | handlers: billing.ts       | no check after the session is made               | **survived**; stripe: a session completed while the checkout ran: the one it made goes, and it says so                                                         |
| N13 | handlers: billing.ts       | the session made beside a subscription left open | **survived**; stripe: a session completed while the checkout ran: the one it made goes, and it says so                                                         |
| N14 | handlers: billing.ts       | every expiry failure swallowed                   | **survived**; stripe: an open session Stripe fails to expire: no second made beside it                                                                         |
| N15 | handlers: billing.ts       | a session no longer open fails the checkout      | **survived**; stripe: a session completed while the checkout ran: the one it made goes, and it says so                                                         |
| N16 | handlers: billing.ts       | an expired incomplete one bills                  | **survived**; stripe: a subscription Stripe will never bill again does not stop a checkout                                                                     |
| N17 | handlers: billing.ts       | of two, not the later                            | **survived**; stripe: of two, the later by when Stripe made it, not by its id                                                                                  |
| N18 | handlers: billing.ts       | a billing one not preferred                      | **survived**; stripe: one that bills over a later one that ended                                                                                               |
| N19 | handlers: billing.ts       | another installation's stored one kept           | **survived**; stripe: a stored one Stripe says is now another's, or has none of: replaced                                                                      |
| N20 | handlers: billing.ts       | a stored one Stripe has none of: 500             | **survived**; stripe: a stored one Stripe says is now another's, or has none of: replaced                                                                      |
| N21 | handlers: billing.ts       | the write in place of none                       | stripeAttacks: a seat sync reading an old subscription does not undo a new one                                                                                 |
| N22 | handlers: billing.ts       | the same written again                           | **survived**; stripe: a subscription stored as Stripe has it: nothing written again                                                                            |
| N23 | handlers: billing.ts       | no hold check before a seat change               | **survived**; stripe: a run whose hold another took writes nothing (Stripe's active)                                                                           |
| N24 | handlers: billing.ts       | seats as the page read them                      | stripeAttacks: a seat freed while the sync reads Stripe is not billed                                                                                          |
| N25 | handlers: billing.ts       | the sync's place not moved                       | stripeAttacks: ten workspaces skipped do not stop the eleventh                                                                                                 |
| N26 | handlers: billing.ts       | no wrap to the first                             | stripeAttacks: a run that lost its hold writes nothing, to Stripe or the store                                                                                 |
| N27 | handlers: billing.ts       | one failure stops the run                        | stripeAttacks: one workspace Stripe refuses does not stop the rest                                                                                             |
| N28 | handlers: billing.ts       | an ended subscription stored without the hold    | **survived**; stripe: a run whose hold another took writes nothing (Stripe's canceled)                                                                         |
| N29 | handlers: billing.ts       | the hold never let go                            | stripe: holds the sync through every call to Stripe, and lets it go after                                                                                      |
| N30 | handlers: billing.ts       | control: not applied                             | control: not applied                                                                                                                                           |
| N31 | workspace: StripeLedger.ts | a later customer replaces the first              | stripeLedger: a workspace's customer is the first recorded, and its own                                                                                        |
| N32 | workspace: StripeLedger.ts | the hold's end not checked                       | stripeLedger: one seat sync holds at a time, until its hold ends or it lets go                                                                                 |
| N33 | workspace: StripeLedger.ts | any run moves the place                          | stripeLedger: the sync's place moves only while its run holds                                                                                                  |
| N34 | workspace: Billing.ts      | a subscription replaces any                      | stripeAttacks: a seat sync reading an old subscription does not undo a new one                                                                                 |
| N35 | workspace: Billing.ts      | a quantity set on any subscription               | stripeLedger: under a seat sync's hold, only while it holds                                                                                                    |
| N36 | workspace: Billing.ts      | a quantity set without the hold                  | stripeLedger: under a seat sync's hold, only while it holds                                                                                                    |
| N37 | workspace: Billing.ts      | a subscription replaced without the hold         | stripeLedger: under a seat sync's hold, only while it holds                                                                                                    |
| N38 | handlers: Stripe.ts        | any price's subscription a workspace's           | **survived**; stripe: another product's subscription on the customer does not stop a checkout                                                                  |
| N39 | handlers: Stripe.ts        | subscriptions of another customer kept           | **equivalent**: Stripe's list with `customer=` returns that customer's subscriptions only (its documented filter; the fake keeps it), so the filter drops none |
| N40 | handlers: Stripe.ts        | another product's subscriptions counted          | **survived**; stripe: another product's subscription on the customer does not stop a checkout                                                                  |
| N41 | handlers: Stripe.ts        | a customer's key of the request's own            | stripe: cut before or after Stripe takes any of its calls, and sent again: one session, its own                                                                |
| N42 | handlers: Stripe.ts        | one session read                                 | stripeAttacks: two clicks at once, the first slow at Stripe: one session                                                                                       |
| N43 | handlers: StripeHttp.ts    | a redirect a refusal                             | stripe: a redirect is Stripe failing to answer, and is never followed                                                                                          |
| N44 | handlers: StripeHttp.ts    | Stripe's error type not carried                  | **survived**; stripe: a key another request used for another form: the sessions read again, one made                                                           |
| N45 | handlers: StripeWire.ts    | the form mark read from another key              | stripe: a checkout sent again is the same session at Stripe, its URL the same                                                                                  |
| N46 | handlers: StripeWire.ts    | checking stops at the first match                | stripe: each signature is checked by the platform's own `crypto.subtle.verify`, none compared here                                                             |
| N47 | handlers: StripeWire.ts    | when Stripe made it not read                     | **survived**; stripe: of two, the later by when Stripe made it, not by its id                                                                                  |
| N48 | handlers: billing.ts       | one round                                        | stripe: a 500 Stripe keeps under the key, its session made: found, not made twice                                                                              |
| N49 | handlers: billing.ts       | a key moved on past a 409                        | stripe: two checkouts of different forms at once, the first slow: one session open                                                                             |
| M06 | handlers: StripeWire.ts    | the review's M06: an id not escaped              | stripe: a subscription's id is escaped in its path; a key on an object's prototype is no key                                                                   |
| M07 | handlers: StripeWire.ts    | the review's M07: a prototype key read           | stripe: a subscription's id is escaped in its path; a key on an object's prototype is no key                                                                   |
| M15 | handlers: StripeHttp.ts    | the review's M15: redirects followed             | stripe: a redirect is Stripe failing to answer, and is never followed                                                                                          |
| M18 | handlers: StripeHttp.ts    | the review's M18: no budget not down             | stripe: outside a budget, a call sends nothing and fails `down`                                                                                                |
| M19 | handlers: StripeHttp.ts    | the review's M19: a call at the deadline         | stripe: at its deadline, a call sends nothing                                                                                                                  |
| M20 | handlers: StripeHttp.ts    | the review's M20: a wait past the deadline       | stripe: no wait for a retry the deadline would not leave time to send                                                                                          |
| M21 | handlers: StripeHttp.ts    | the review's M21: no doubling                    | stripe: a retry waits half a second, then a second                                                                                                             |
| M22 | handlers: StripeHttp.ts    | the review's M22: a 300 taken                    | stripe: a redirect is Stripe failing to answer, and is never followed                                                                                          |
| M25 | handlers: Stripe.ts        | the review's M25: a trial end below zero         | stripe: a trial's end below zero, or past what milliseconds hold, is none                                                                                      |
| M26 | handlers: Stripe.ts        | the review's M26: a trial end past milliseconds  | stripe: a trial's end below zero, or past what milliseconds hold, is none                                                                                      |
| M27 | handlers: Stripe.ts        | the review's M27: an expiry's key its own        | stripe: an expiry is sent under one key, the session's own, however often                                                                                      |
| M37 | handlers: billing.ts       | the review's M37: a status change unseen         | stripeAttacks: canceled, then subscribing again with the same seats: a page that works                                                                         |
| M38 | handlers: billing.ts       | the review's M38: a trial end change unseen      | stripe: Stripe's trial end changing after the write: written again                                                                                             |

## The Stripe slice, round 3: one key a checkout, MergeLoop's by product, whole lists

`/tmp/stripe-author-r3/mutate.py`: each mutant alone, the suites in order (`stripeRecheck`,
`stripeSurvivors`, `stripeAttacks`, `stripe`, `stripeFixtures`, `stripeRust`, `stripeLedger`, `history`,
`walk`, the billing and webhook halves of `fixtures`), `--bail 1`, the first failing test named, the
source restored. Survivors got a test, then were run again against it.

31 mutants of this round's code, three wrong implementations of mine among them (WR1: any 5xx
moves the key; WR2: MergeLoop's by price; WR3: the cursor passes every workspace of its page), the
re-check's W6 (the cursor never passes a failure), and a control. 9 survived the first run, each a missing test, written, and killed by it on the rerun: P01, P04, P08,
P10, P15, P23, P24, P28, P29. P06's first form did not compile, and was run again in one that does. No
equivalent. P04's test calls `openSession` itself (exported for it): a route's budget never leaves a
create with nothing to send.

The re-check's 22 surviving mutants, at the code as it is now: all killed. R01 is P09 here.

| ID  | File                    | Mutant                                                              | Killed by                                                                                                         |
| --- | ----------------------- | ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| P01 | handlers: billing.ts    | a 500 moves the key though not replayed                             | **survived**; stripe: P01: a 500 Stripe did not keep moves no request to a key of its own                         |
| WR1 | handlers: billing.ts    | wrong implementation: any 5xx moves the key                         | stripeRecheck: a request that met 503s and one that did not make one session between them                         |
| P03 | handlers: billing.ts    | the customer's key never moves                                      | stripeRecheck: a 500 Stripe saved for the customer: one customer, made under the next key                         |
| P04 | handlers: billing.ts    | a spent budget read as Stripe down                                  | **survived**; stripe: P04: a create the budget left nothing for fails at once, in its own words                   |
| P05 | handlers: billing.ts    | the key ignores the keys spent                                      | stripeRecheck: a 500 Stripe saved and replays: every request moves to the same next key                           |
| P06 | handlers: billing.ts    | the key ignores the newest session                                  | stripeRecheck: an open session behind three newer ended ones is found (first run: did not compile; target fixed)  |
| P07 | handlers: Stripe.ts     | a session listed open that is not, taken as open                    | stripeSurvivors: R19: a session listed as open that is not is no open session                                     |
| P08 | handlers: Stripe.ts     | open sessions past a page taken in part                             | **survived**; stripe: P08: open sessions past a page are refused, not read in part                                |
| P09 | handlers: Stripe.ts     | one page of subscriptions                                           | stripeRecheck: an active subscription behind a hundred newer ended ones is seen                                   |
| P10 | handlers: Stripe.ts     | subscriptions past the pages taken in part                          | **survived**; stripe: P10: subscriptions past the pages read are refused, not read in part                        |
| P11 | handlers: Stripe.ts     | any product's subscription MergeLoop's                              | stripe: another product's subscription on the customer does not stop a checkout                                   |
| WR2 | handlers: Stripe.ts     | wrong implementation: MergeLoop's by its price                      | stripeRecheck: subscribers on the old price are still billed, ended, and refused a second                         |
| P13 | handlers: Stripe.ts     | the product asked each time                                         | stripeRecheck: an active subscription behind a hundred newer ended ones is seen                                   |
| P14 | handlers: billing.ts    | access no rank of its own                                           | stripeRecheck: an earlier active one kept over a later incomplete one                                             |
| P15 | handlers: billing.ts    | an ended one over one that bills                                    | **survived**; stripe: P15: one that bills over a later one ended                                                  |
| P16 | handlers: billing.ts    | two that bill not logged                                            | stripeRecheck: two that bill: an error naming the installation and both, at each sight                            |
| P17 | handlers: billing.ts    | the webhook does not log two                                        | stripeRecheck: two that bill: an error naming the installation and both, at each sight                            |
| P18 | handlers: billing.ts    | the checkout does not log two before                                | stripeRecheck: two that bill: an error naming the installation and both, at each sight                            |
| P19 | handlers: billing.ts    | the portal for a stored customer only                               | stripeRecheck: a customer refused a checkout is not refused the portal                                            |
| P20 | handlers: billing.ts    | the view manageable by the store only                               | stripeRecheck: a customer refused a checkout is not refused the portal                                            |
| P21 | handlers: billing.ts    | no last look                                                        | stripeRecheck: a subscription stored while the checkout ran: its session goes, and it says so                     |
| P22 | handlers: billing.ts    | the last look ignores the store                                     | stripeRecheck: a subscription stored while the checkout ran: its session goes, and it says so                     |
| P23 | handlers: billing.ts    | a session found among others skips the last look                    | **survived**; stripe: P23: its own session found beside another: the last look still runs                         |
| P24 | handlers: billing.ts    | no cap on the sessions expired                                      | **survived**; stripe: P24: more open sessions than a round expires: refused, none expired                         |
| WR3 | handlers: billing.ts    | wrong implementation: the cursor passes every workspace of the page | stripeRecheck: two workspaces that hang starve none: 25 due, all reached in four runs                             |
| W6  | handlers: billing.ts    | the review's W6: the cursor never passes a failure                  | stripeRecheck: two workspaces that hang starve none: 25 due, all reached in four runs                             |
| P27 | handlers: billing.ts    | no word of what is still due                                        | stripeRecheck: two workspaces that hang starve none: 25 due, all reached in four runs                             |
| P28 | handlers: billing.ts    | the hold checked for now only                                       | **survived**; stripe: P28: a hold that ends before the budget does stops the seat change                          |
| P29 | workspace: Billing.ts   | every live subscription counted due                                 | **survived**; stripe: P29: a run that leaves nothing due says nothing of it                                       |
| P30 | handlers: Stripe.ts     | the second page the first again                                     | stripeRecheck: an active subscription behind a hundred newer ended ones is seen                                   |
| P32 | handlers: Stripe.ts     | the customer's key the same, spent or not                           | stripeRecheck: a 500 Stripe saved for the customer: one customer, made under the next key                         |
| P99 | handlers: billing.ts    | control: not applied                                                | control: not applied                                                                                              |
| R03 | handlers: Stripe.ts     | the re-check's R03: a customer unescaped                            | stripeSurvivors: R03, R04: a customer is escaped in each list's query                                             |
| R04 | handlers: Stripe.ts     | the re-check's R04: a customer unescaped                            | stripeSurvivors: R03, R04: a customer is escaped in each list's query                                             |
| R05 | handlers: Stripe.ts     | the re-check's R05: a customer without an id taken                  | stripeSurvivors: R05: a customer Stripe answered without an id is a failure                                       |
| R06 | handlers: Stripe.ts     | the re-check's R06: a time past milliseconds taken                  | stripeSurvivors: R06, R07, R11: when Stripe made it, read as none past what a number holds, absent, or below zero |
| R11 | handlers: Stripe.ts     | the re-check's R11: a time below zero taken                         | stripeSurvivors: R06, R07, R11: when Stripe made it, read as none past what a number holds, absent, or below zero |
| R08 | handlers: Stripe.ts     | the re-check's R08: a session without an id taken                   | stripeSurvivors: R08, R18: a session listed without an id is a failure                                            |
| R18 | handlers: StripeWire.ts | the re-check's R18: a session's id may be none                      | stripeSurvivors: R08, R18: a session listed without an id is a failure                                            |
| R19 | handlers: StripeWire.ts | the re-check's R19: every session open                              | stripeSurvivors: R19: a session listed as open that is not is no open session                                     |
| R21 | handlers: StripeWire.ts | the re-check's R21: a list without data its own item                | stripeSurvivors: R21: a list without its data is empty                                                            |
| R26 | handlers: billing.ts    | the re-check's R26: only access bills                               | stripeRecheck: a customer refused a checkout is not refused the portal                                            |
| R27 | handlers: billing.ts    | the re-check's R27: a tie to the lesser id                          | stripeSurvivors: R27: of two made in the same second, the greater id, in either order                             |
| R29 | handlers: billing.ts    | the re-check's R29: a short mark                                    | stripeSurvivors: R29: a session's form mark is 32 hex digits                                                      |
| R30 | handlers: billing.ts    | the re-check's R30: a 400 to send again swallowed                   | stripeSurvivors: R30: an expiry Stripe says to send again is no session ended                                     |
| R35 | handlers: billing.ts    | the re-check's R35: a 404 to send again taken                       | stripeSurvivors: R35: a stored subscription Stripe failed to read, though 404, keeps it: 500                      |
| R36 | handlers: billing.ts    | the re-check's R36: another id the same                             | stripeSurvivors: R36: another subscription of the same fields is still another, and written                       |
| R37 | handlers: billing.ts    | the re-check's R37: another customer the same                       | stripeSurvivors: R37, R38: a stored subscription whose customer Stripe changed is written                         |
| R38 | handlers: billing.ts    | the re-check's R38: another item the same                           | stripeSurvivors: R37, R38: a stored subscription whose item Stripe changed is written                             |
| R39 | handlers: billing.ts    | the re-check's R39: a run goes on without its hold                  | stripeSurvivors: R39: a run whose hold another took asks Stripe of no workspace after                             |
| R40 | handlers: billing.ts    | the re-check's R40: a place of 1 read as none                       | stripeSurvivors: R40: a run starts after the installation the last got past, the first too                        |
| R48 | workspace: Billing.ts   | the re-check's R48: a hold at its end still held                    | stripeLedger: under a seat sync's hold, only while it holds                                                       |
| R07 | handlers: Stripe.ts     | the re-check's R07: no time, the latest                             | stripeSurvivors: R06, R07, R11: when Stripe made it, read as none past what a number holds, absent, or below zero |
| R43 | handlers: billing.ts    | the re-check's R43: the release unbounded                           | stripeSurvivors: R43: a release that hangs holds the run no longer than its bound                                 |

## The owner rule: who may change a workspace

`/tmp/org-owner-author/mutate.py`: each mutant alone, `vitest run --bail 1` over
`ownerRoutes.test.ts`, `ownerWalk.test.ts`, then github's `user.test.ts` and `owner.test.ts`, the
first failing test named, the source restored.

33 mutants and a control: 26 killed at once; 6 survived, all in how strictly `user/owner.ts`
reads GitHub's answers (another installation's id, a `members` value GitHub does not send, an
account type, a membership state, a `/user` failure carrying an id, no time limit). Each was a
missing test: github's `owner.test.ts` now holds each, and all six are killed on the rerun. One
mutant (W07) first missed its text and was rerun as written; it is killed. The control survived.
Eight wrong versions of the rule are kept as fixtures (`fixtures/ownerPorts.ts`) and rejected
by `ownerFixtures.test.ts`.

| ID  | File                  | Mutant                                        | Killed by                                                                                                                                              |
| --- | --------------------- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| O01 | owners.ts             | approval read backwards                       | test/ownerRoutes.test.ts > GitHub decides at each write > an owner demoted between two writes: the second is refused                                   |
| O02 | owners.ts             | the rule whether or not approved              | test/ownerRoutes.test.ts > GitHub decides at each write > approval given between two writes: the member's second is refused                            |
| O03 | owners.ts             | a pending admin an owner                      | test/ownerWalk.test.ts > the owner rule, walked > settings.setRepoDefaults: as each kind, as the rule says                                             |
| O04 | owners.ts             | any active member an owner                    | test/ownerRoutes.test.ts > GitHub decides at each write > an owner demoted between two writes: the second is refused                                   |
| O05 | owners.ts             | a billing manager an owner                    | test/ownerWalk.test.ts > the owner rule, walked > settings.setRepoDefaults: as each kind, as the rule says                                             |
| O06 | owners.ts             | anyone a personal account's                   | test/ownerWalk.test.ts > the owner rule, walked > settings.setRepoDefaults: as each kind, as the rule says                                             |
| O07 | owners.ts             | a hidden membership an owner                  | test/ownerWalk.test.ts > the owner rule, walked > settings.setRepoDefaults: as each kind, as the rule says                                             |
| O08 | owners.ts             | a hidden membership GitHub failing            | test/ownerWalk.test.ts > the owner rule, walked > settings.setRepoDefaults: as each kind, as the rule says                                             |
| O09 | owners.ts             | a rate limit a refusal                        | test/ownerWalk.test.ts > the owner rule, walked > settings.setRepoDefaults: as each kind, as the rule says                                             |
| O10 | owners.ts             | a revoked token GitHub failing                | test/ownerRoutes.test.ts > GitHub decides at each write > a token GitHub no longer takes, asked for the membership: sign in again                      |
| O11 | owners.ts             | a membership read failing a refusal           | test/ownerWalk.test.ts > the owner rule, walked > settings.setRepoDefaults: as each kind, as the rule says                                             |
| O12 | owners.ts             | a personal account asked as an organization   | test/ownerWalk.test.ts > the owner rule, walked > settings.setRepoDefaults: as each kind, as the rule says                                             |
| O13 | owners.ts             | no workspace check first                      | test/ownerWalk.test.ts > the owner rule, walked > settings.setRepoDefaults: one who cannot see the workspace, as before                                |
| O14 | owners.ts             | the installation failing read as not approved | test/ownerWalk.test.ts > the owner rule, walked > settings.setRepoDefaults: as each kind, as the rule says                                             |
| U01 | github: user/owner.ts | the installation read retried                 | test/ownerWalk.test.ts > the owner rule, walked > settings.setRepoDefaults: as each kind, as the rule says                                             |
| U02 | github: user/owner.ts | another installation's answer taken           | **survived**; test/owner.test.ts > the installation, as the App reads it > an answer GitHub would not send fails: another id, a members value, a type  |
| U03 | github: user/owner.ts | any members value taken                       | **survived**; test/owner.test.ts > the installation, as the App reads it > an answer GitHub would not send fails: another id, a members value, a type  |
| U04 | github: user/owner.ts | an answer without permissions taken           | test/ownerWalk.test.ts > the owner rule, walked > settings.setRepoDefaults: as each kind, as the rule says                                             |
| U05 | github: user/owner.ts | no membership read as failing                 | test/ownerWalk.test.ts > the owner rule, walked > settings.setRepoDefaults: as each kind, as the rule says                                             |
| U06 | github: user/owner.ts | any state taken                               | **survived**; test/owner.test.ts > the caller, as their own token reads them > a membership: active or pending, with its role; 404 none; any other sta |
| U07 | github: user/owner.ts | a /user failure with an id taken              | **survived**; test/owner.test.ts > the caller, as their own token reads them > their id, only from a 2xx                                               |
| U08 | github: user/owner.ts | any account type taken                        | **survived**; test/owner.test.ts > the installation, as the App reads it > an answer GitHub would not send fails: another id, a members value, a type  |
| U09 | github: user/owner.ts | the installation read unbounded               | **survived**; test/owner.test.ts > the installation, as the App reads it > GitHub silent past 30 seconds: it fails, and is sent once                   |
| W01 | the route's handler   | set_api_key without the rule                  | test/ownerWalk.test.ts > the owner rule, walked > settings.setApiKey: as each kind, as the rule says                                                   |
| W02 | the route's handler   | delete_api_key without the rule               | test/ownerRoutes.test.ts > GitHub decides at each write > an owner demoted between two writes: the second is refused                                   |
| W03 | the route's handler   | start_chatgpt_login without the rule          | test/ownerWalk.test.ts > the owner rule, walked > settings.startChatgptLogin: as each kind, as the rule says                                           |
| W04 | the route's handler   | poll_chatgpt_login without the rule           | test/ownerWalk.test.ts > the owner rule, walked > settings.pollChatgptLogin: as each kind, as the rule says                                            |
| W05 | the route's handler   | delete_chatgpt_login without the rule         | test/ownerWalk.test.ts > the owner rule, walked > settings.deleteChatgptLogin: as each kind, as the rule says                                          |
| W06 | the route's handler   | set_repo_defaults without the rule            | test/ownerWalk.test.ts > the owner rule, walked > settings.setRepoDefaults: as each kind, as the rule says                                             |
| W07 | the route's handler   | set_review_settings without the rule          | test/ownerWalk.test.ts > the owner rule, walked > reviewSettings.setReviewSettings: as each kind, as the rule says                                     |
| W08 | the route's handler   | checkout without the rule                     | test/ownerWalk.test.ts > the owner rule, walked > billing.checkout: as each kind, as the rule says                                                     |
| W09 | the route's handler   | portal without the rule                       | test/ownerWalk.test.ts > the owner rule, walked > billing.portal: as each kind, as the rule says                                                       |
| W10 | the route's handler   | free_seat without the rule                    | test/ownerWalk.test.ts > the owner rule, walked > billing.freeSeat: as each kind, as the rule says                                                     |
| C00 | owners.ts             | control: nothing changed                      | control: survives                                                                                                                                      |

## The owner rule, round 2: the review's findings

`/tmp/org-owner-author-r2/mutate.py`: each mutant alone, `vitest run --bail 1` over github's
`owner.test.ts` and `transport.test.ts`, then `ownerRoutes`, `ownerWalk`, `ownerFixtures`, and the
server's owner-rule test; the first failing test named, the source restored.

28 mutants and a control: 26 killed, 2 claimed equivalent (below), the control survived. Round 3
found T03 not equivalent and killed it; U04's check was removed. A06 first ran
without `ownerFixtures.test.ts` in the suites and survived; with it (its workspace-2 test runs the
real rule too), killed. The review's 12 survivors and 3 surviving wrong ports each have a test in
this round (`ownerWalk.ts`' kinds, `ownerFixtures.test.ts`, github's `owner.test.ts`, the server's
`http.test.ts`).

| ID  | File                      | Mutant                                        | Killed by                                                                                                                                                                              |
| --- | ------------------------- | --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A01 | handlers: owners.ts       | F1 again: a personal account waits on members | test/ownerWalk.test.ts > the owner rule, walked > settings.setRepoDefaults: as each kind, as the rule says                                                                             |
| A02 | handlers: owners.ts       | a personal account anyone's                   | test/ownerWalk.test.ts > the owner rule, walked > settings.setRepoDefaults: as each kind, as the rule says                                                                             |
| A03 | handlers: owners.ts       | SAML read as not an owner                     | test/ownerWalk.test.ts > the owner rule, walked > settings.setRepoDefaults: as each kind, as the rule says                                                                             |
| A04 | handlers: owners.ts       | an unexplained 403 a refusal                  | test/ownerWalk.test.ts > the owner rule, walked > settings.setRepoDefaults: as each kind, as the rule says                                                                             |
| A05 | handlers: owners.ts       | the organization by an old name               | test/ownerWalk.test.ts > the owner rule, walked > settings.setRepoDefaults: as each kind, as the rule says                                                                             |
| A06 | handlers: owners.ts       | always installation 1                         | **survived** without `ownerFixtures`; test/ownerFixtures.test.ts > the owner rule got subtly wrong > the rule asked of installation 1 whatever the request names: a member of 2 writes |
| A07 | handlers: owners.ts       | a revoked token GitHub failing                | test/ownerRoutes.test.ts > GitHub decides at each write > a token GitHub no longer takes, asked for the membership: sign in again                                                      |
| A08 | handlers: owners.ts       | an unapproved organization's rule             | test/ownerRoutes.test.ts > GitHub decides at each write > approval given between two writes: the member's second is refused                                                            |
| U01 | github: user/owner.ts     | redirects followed                            | test/owner.test.ts > each read is GitHub's own answer, one request, of a bounded size > a redirect, on GitHub's host or off it, fails: not followed                                    |
| U02 | github: user/owner.ts     | no bound of its own                           | test/owner.test.ts > each read is GitHub's own answer, one request, of a bounded size > an answer past OWNER_BYTES fails, as it streams: never held wh                                 |
| U03 | github: user/owner.ts     | retried                                       | test/owner.test.ts > the caller, as their own token reads them > their id, only from a 2xx                                                                                             |
| U04 | github: user/owner.ts     | the answer's origin not checked               | equivalent: with redirects refused (U01, killed), every answer is the one the request that carried the credential got from `API + path`; the check is a second guard                   |
| U05 | github: user/owner.ts     | SAML not told apart                           | test/owner.test.ts > each read is GitHub's own answer, one request, of a bounded size > the membership: SAML's 403 told apart; another 403 GitHub refu                                 |
| U06 | github: user/owner.ts     | any account login taken                       | test/owner.test.ts > the installation, as the App reads it > an answer GitHub would not send fails: another id, a members value, a type                                                |
| U07 | github: user/owner.ts     | the login unencoded                           | test/owner.test.ts > each read is GitHub's own answer, one request, of a bounded size > a login is one encoded segment: an underscore taken, no name c                                 |
| U08 | github: user/owner.ts     | a /user refusal read for an id                | test/owner.test.ts > the caller, as their own token reads them > their id, only from a 2xx                                                                                             |
| P01 | github: http/paths.ts     | an underscore refused                         | test/owner.test.ts > each read is GitHub's own answer, one request, of a bounded size > a login is one encoded segment: an underscore taken, no name c                                 |
| T01 | github: http/transport.ts | redirects followed whatever the caller says   | test/transport.test.ts > transport > aRedirectIsRefusedWhereTheCallerSaysSo                                                                                                            |
| T02 | github: http/transport.ts | a body held past its bound                    | test/transport.test.ts > transport > anAnswerPastItsBoundFailsAndIsNotHeld                                                                                                             |
| T03 | github: http/transport.ts | a length past the bound read anyway           | equivalent in every answer: a body past the bound fails on the stream check (T02, killed); the length check only spares reading it                                                     |
| T04 | github: http/transport.ts | the caller's bound ignored                    | test/transport.test.ts > transport > anAnswerPastItsBoundFailsAndIsNotHeld                                                                                                             |
| L01 | github: http/rateLimit.ts | GitHub's words in one case only               | test/transport.test.ts > transport > everyShapeGitHubSendsARateLimitInIsOne                                                                                                            |
| L02 | github: http/rateLimit.ts | an HTTP-date no limit                         | test/transport.test.ts > transport > everyShapeGitHubSendsARateLimitInIsOne                                                                                                            |
| L03 | github: http/rateLimit.ts | a huge retry-after no limit                   | test/transport.test.ts > transport > everyShapeGitHubSendsARateLimitInIsOne                                                                                                            |
| B01 | handlers: billing.ts      | free_seat asks the rule before billing's off  | test/ownerRoutes.test.ts > billing off, Stripe's budget, and what a route checks first > freeSeat, billing off: 404 billing is off, GitHub not asked                                   |
| B02 | handlers: billing.ts      | checkout's rule inside Stripe's budget        | test/ownerRoutes.test.ts > billing off, Stripe's budget, and what a route checks first > checkout: GitHub's time before the rule's answer is not Strip                                 |
| S01 | handlers: settings.ts     | set_api_key reads the provider first          | test/ownerRoutes.test.ts > billing off, Stripe's budget, and what a route checks first > set_api_key: the rule before the provider's name or the key i                                 |
| W01 | server: Services.ts       | the Worker wires a no-op                      | server: test/http.test.ts > the owner rule > is wired: a workspace-wide write asks GitHub's App                                                                                        |
| C00 | handlers: owners.ts       | control                                       | control: survives                                                                                                                                                                      |

## The owner rule, round 3: the re-check

`/tmp/org-owner-author-r3/mutate.py`, as round 2's. The re-check's non-equivalent survivors (N05,
N07, N13, N14, N20, N21, N24–N26, N29), round 2's T03, which the re-check showed is not equivalent
(a length said past the bound refuses even a short body), and this round's fixes reverted one at a
time (F01–F07). U04 of round 2 is gone: the origin check it mutated was removed, as redirects are
refused before any answer is read.

19 mutants and a control: 18 killed at once; F05 survived, a raw body's words read as a limit, and
is killed by a non-JSON body in `aRefusalQuotingRateLimitIsNoRateLimit`. The control survived.

| ID  | File                      | Mutant                                                 | Killed by                                                                                                                                            |
| --- | ------------------------- | ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| N05 | github: http/rateLimit.ts | a past date a negative wait                            | test/transport.test.ts > transport > everyShapeGitHubSendsARateLimitInIsOne                                                                          |
| N07 | github: http/rateLimit.ts | a blank retry-after a limit                            | test/transport.test.ts > transport > everyShapeGitHubSendsARateLimitInIsOne                                                                          |
| N13 | github: http/transport.ts | a length at the bound refused                          | test/transport.test.ts > transport > aLengthSaidUpFrontIsHeldToTheBoundExactly                                                                       |
| N14 | github: http/transport.ts | a length past the bound keeps its connection           | test/transport.test.ts > transport > aLengthSaidUpFrontIsHeldToTheBoundExactly                                                                       |
| T03 | github: http/transport.ts | a length past the bound read anyway                    | test/transport.test.ts > transport > aLengthSaidUpFrontIsHeldToTheBoundExactly                                                                       |
| N20 | github: user/owner.ts     | any SSO header SAML                                    | test/owner.test.ts > the round's re-check > SAML told apart only on a 403 that says it requires it, in any case                                      |
| N21 | github: user/owner.ts     | SAML on any status                                     | test/owner.test.ts > the round's re-check > SAML told apart only on a 403 that says it requires it, in any case                                      |
| N22 | github: user/owner.ts     | SAML case-sensitive                                    | test/owner.test.ts > the round's re-check > SAML told apart only on a 403 that says it requires it, in any case                                      |
| N24 | handlers: billing.ts      | checkout: billing off before the workspace check       | test/ownerRoutes.test.ts > billing off, Stripe's budget, and what a route checks first > checkout, billing off: 404 billing is off, GitHub not asked |
| N25 | handlers: billing.ts      | portal: billing off before the workspace check         | test/ownerRoutes.test.ts > billing off, Stripe's budget, and what a route checks first > portal, billing off: 404 billing is off, GitHub not asked   |
| N26 | handlers: billing.ts      | free_seat: billing off before the workspace check      | test/ownerRoutes.test.ts > billing off, Stripe's budget, and what a route checks first > freeSeat, billing off: 404 billing is off, GitHub not asked |
| N29 | handlers: owners.ts       | a personal account falls through to the organization's | test/ownerWalk.test.ts > the owner rule, walked > settings.setRepoDefaults: as each kind, as the rule says                                           |
| F01 | github: http/paths.ts     | a lone surrogate thrown                                | test/owner.test.ts > the round's re-check > a name with a lone surrogate is GitHub failing, never a thrown defect                                    |
| F02 | github: http/paths.ts     | a ref's lone surrogate thrown                          | test/owner.test.ts > every name the client puts in a URL > a lone surrogate fails typed: a ref, a part, a segment                                    |
| F03 | github: http/transport.ts | a streamed call's refusal unbounded                    | test/transport.test.ts > transport > aStreamedCallsRefusalIsBoundedToo                                                                               |
| F04 | github: http/rateLimit.ts | any body quoting rate limit a limit                    | test/transport.test.ts > transport > aRefusalQuotingRateLimitIsNoRateLimit                                                                           |
| F05 | github: http/rateLimit.ts | a raw body's words read                                | **survived**; test/transport.test.ts > transport > aRefusalQuotingRateLimitIsNoRateLimit                                                             |
| F06 | github: http/rateLimit.ts | GitHub's messages in one case                          | test/transport.test.ts > transport > everyShapeGitHubSendsARateLimitInIsOne                                                                          |
| F07 | github: http/transport.ts | a 3xx without a location taken                         | test/transport.test.ts > transport > everyThreeHundredFailsWhereRedirectsAreRefused                                                                  |
| C00 | handlers: owners.ts       | control                                                | control: survives                                                                                                                                    |

## The limiter: the owner rule's writes and `/api/v1`

`/tmp/rate-limit-author/mutate.py`: each mutant alone, `vitest run --bail 1` over `limiter`, `limits`,
`ownerWalk`, `ownerRoutes` and `ownerFixtures`, then the server's owner-rule tests; the first failing
test named, the source restored.

16 mutants and a control: 15 killed at once; L15 survived, `x-ratelimit-limit` dropped, as `/api/v1`
answered only refusals and the header went only on the route's own answers. The header now goes on
every answer, as the Rust's, and a test holds it: killed on the rerun. The control survived. Six wrong
uses of the limiter are kept as fixtures (`fixtures/limitPorts.ts`), each rejected by `limits.test.ts`.

| ID  | File                 | Mutant                                | Killed by                                                                                                                             |
| --- | -------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| L01 | handlers: owners.ts  | counted after GitHub                  | test/limits.test.ts > the limiter used subtly wrong > counted after GitHub is asked: a caller past the bound still spends the App's   |
| L02 | handlers: owners.ts  | not counted                           | test/limits.test.ts > the owner rule's writes, counted > a caller's tenth write a minute is their last; another's are their own       |
| L03 | handlers: owners.ts  | no workspace count                    | test/limits.test.ts > the owner rule's writes, counted > a workspace's thirtieth write a minute is its last, whoever makes them       |
| L04 | handlers: owners.ts  | no caller count                       | test/limits.test.ts > the owner rule's writes, counted > a caller's tenth write a minute is their last; another's are their own       |
| L05 | handlers: owners.ts  | the limiter down lets a write through | test/limits.test.ts > the limiter used subtly wrong > the limiter's fault a 500: it is 503, nothing done                              |
| L06 | handlers: owners.ts  | a 429 with no Retry-After             | test/limits.test.ts > the owner rule's writes, counted > a caller's tenth write a minute is their last; another's are their own       |
| L07 | handlers: Limiter.ts | every user one key                    | test/limiter.test.ts > the limiter > a key is who the caller's check found, never a token, within the deployment                      |
| L08 | handlers: Limiter.ts | a token in a key                      | test/limiter.test.ts > the limiter > a key is who the caller's check found, never a token, within the deployment                      |
| L09 | handlers: Limiter.ts | one fewer than the allowance          | test/limiter.test.ts > the limiter > in memory: each key its own allowance, a window at a time, on the clock                          |
| L10 | handlers: Limiter.ts | a window that never turns             | test/limiter.test.ts > the limiter > in memory: each key its own allowance, a window at a time, on the clock                          |
| L11 | handlers: Limiter.ts | a binding waited on forever           | test/limiter.test.ts > the limiter > on bindings: a binding failing, or slower than TAKE_MS, is LimiterDown                           |
| L12 | handlers: Limiter.ts | deployments count together            | test/limiter.test.ts > the limiter > a key is who the caller's check found, never a token, within the deployment                      |
| L13 | handlers: v1.ts      | v1 fails closed                       | test/limits.test.ts > /api/v1, past its bound > the limiter down: served as it would be, never a 500                                  |
| L14 | handlers: v1.ts      | v1's 429 without Retry-After          | test/limits.test.ts > /api/v1, past its bound > each kind of caller: counted after the caller's check, 429 as the Rust's              |
| L15 | handlers: v1.ts      | v1's limit unsaid                     | **survived** first; test/limits.test.ts > /api/v1, past its bound > within the bound: the route's own answer, with the allowance said |
| L16 | handlers: v1.ts      | v1 one key for all                    | test/limits.test.ts > /api/v1, past its bound > one caller's calls spend none of another's                                            |
| C00 | handlers: owners.ts  | control                               | control: survives                                                                                                                     |

## The limiter, round 2: the limiter's own failure, a refused caller, one person one caller

`/tmp/rate-limit-author-r2/mutate.py`: each mutant alone, `vitest run --bail 1` over `limiter`,
`limits`, github's `owner`, `ownerRoutes` and `ownerFixtures`, `ownerWalk`, the server's owner-rule
and `rateLimits` tests, mcp's `units`, then workspace's `sessions`; the first failing test named, the
source restored.

25 mutants and a control. 19 were killed at once, and P02 and P17 did not apply as written: their lines
had been reformatted. Four survived, and each is answered:

- P11, a checkout uncounted: the walk read each route's cost from `WRITES`, so it agreed with any
  change to it. The walk now holds its own table of costs.
- P19, only the first page of `/user/installations` read: nothing tested the paging. Three tests now
  do: found on a later page, listed nowhere, and past `MAX_INSTALLATION_PAGES`.
- P23, a session's user id not read back: a session test now keeps one.
- P15, the owner count keying a token by the token itself: equivalent, as a write needs a sign-in
  and a token alone never reaches the count. The count no longer takes a digest, and the mutant is
  retired.

P02, rewritten for the reformatted line, made a binding that interrupts itself the limiter down
rather than an interruption, and it survived. That was the better behaviour: an interruption from
outside never reaches `catchCause`, which a scratch test confirmed. The code now does the same, and a
test holds it. P02 is now the old code's shape, and that test kills it. The control survived.

| ID  | File                   | Mutant                                                 | Killed by                                                                                                                                                        |
| --- | ---------------------- | ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P01 | handlers: Limiter.ts   | no suspend: a thrown binding                           | test/limiter.test.ts > the limiter > on bindings: the documented answer counts, and nothing else does                                                            |
| P02 | handlers: Limiter.ts   | a binding interrupting itself passed through, not down | the code's former shape, which **survived**: now the code; test/limiter.test.ts > the limiter > on bindings: the documented answer counts, and nothing else does |
| P03 | handlers: Limiter.ts   | any success value taken                                | test/limiter.test.ts > the limiter > on bindings: the documented answer counts, and nothing else does                                                            |
| P04 | handlers: Limiter.ts   | a hang said as a failure                               | test/limiter.test.ts > the limiter > on bindings: a hang past TAKE_MS is the limiter down, timed out                                                             |
| P05 | handlers: Limiter.ts   | the user id ignored                                    | test/limiter.test.ts > the limiter > a key: a user by their GitHub id, else their login in lower case; a token by a keyed digest                                 |
| P06 | handlers: Limiter.ts   | a login's case counts                                  | test/limiter.test.ts > the limiter > a key: a user by their GitHub id, else their login in lower case; a token by a keyed digest                                 |
| P07 | handlers: Limiter.ts   | the path dropped from the scope                        | test/limiter.test.ts > the limiter > a key within its deployment: the whole public URL, so two paths of one host count apart                                     |
| P08 | handlers: Limiter.ts   | a second's window                                      | test/limiter.test.ts > the limiter > in memory: each key its own allowance, a whole window at a time                                                             |
| P09 | handlers: owners.ts    | a poll counted as a write                              | test/limits.test.ts > the owner rule's writes, counted as WRITES says > a sign-in polled every five seconds for a minute, then cancelled: never refused          |
| P10 | handlers: owners.ts    | removing a key counted                                 | test/limits.test.ts > the owner rule's writes, counted as WRITES says > a caller's tenth counted write a minute is their last; another's are their own           |
| P11 | handlers: owners.ts    | a checkout uncounted                                   | **survived** first; test/ownerWalk.test.ts > the owner rule, walked > billing.checkout: as each kind, as the rule says                                           |
| P12 | handlers: owners.ts    | counted before the rule                                | test/limits.test.ts > the owner rule's writes, counted as WRITES says > members refused over and over leave the owner every write                                |
| P13 | handlers: owners.ts    | an unlisted installation written                       | test/ownerWalk.test.ts > the owner rule, walked > settings.setRepoDefaults: as each kind, as the rule says                                                       |
| P14 | handlers: owners.ts    | a poll told it is a write                              | test/limits.test.ts > the owner rule's writes, counted as WRITES says > polls past one a second are refused, as polls                                            |
| P15 | handlers: owners.ts    | the token itself a key                                 | **survived**, equivalent: a write is a signed-in caller's, so the token's digest was never reached. The count now takes no digest; mutant retired                |
| P16 | handlers: v1.ts        | v1: the token itself a key                             | test/limits.test.ts > /api/v1, past its bound > a token is keyed by a digest only the deployment can make, never by itself                                       |
| P17 | handlers: v1.ts        | v1: a malformed call without the header                | test/limits.test.ts > /api/v1, past its bound > a call of the wrong shape is counted, and says the allowance like any other                                      |
| P18 | handlers: v1.ts        | v1: unscoped                                           | test/limits.test.ts > /api/v1, past its bound > a token is keyed by a digest only the deployment can make, never by itself                                       |
| P19 | github: user/owner.ts  | only the first page read                               | **survived** first; test/owner.test.ts > the installation, as the user's own token lists it > found on a later page: each page read until it is, and no further  |
| P20 | github: user/owner.ts  | the first installation taken                           | test/ownerFixtures.test.ts > the owner rule got subtly wrong > the rule asked of installation 1 whatever the request names: a member of 2 writes                 |
| P21 | server: RateLimits.ts  | namespaces one a host                                  | test/rateLimits.test.ts > the Worker's rate-limit bindings > gives two deployments other namespaces: two hosts, two paths of one                                 |
| P22 | server: RateLimits.ts  | every binding the writes' limit                        | test/rateLimits.test.ts > the Worker's rate-limit bindings > declares one a policy, its allowance the policy's, its namespace the deployment's                   |
| P23 | workspace: Sessions.ts | a session's user id not read                           | **survived** first; test/sessions.test.ts > Sessions > aUsersGitHubIdIsKeptWithTheirSession                                                                      |
| P24 | mcp: Call.ts           | MCP drops a 429's Retry-After                          | test/units.test.ts > fromRoute > a503OrA429WithRetryAfterIsARateLimit                                                                                            |
| P25 | vault: crypto.ts       | a keyed digest that is the data                        | test/limits.test.ts > /api/v1, past its bound > a token is keyed by a digest only the deployment can make, never by itself                                       |
| C00 | handlers: owners.ts    | control                                                | control: survives                                                                                                                                                |

## The App's credential, spent with care: a bound per caller, a token kept

`/tmp/claude-501/app-budget/mutate.py`: each mutant alone, `vitest run --bail 1` over github's
`installationTokens` and `auth`, the api tests, handlers' `limiter`, `appBudget` (the bounds, and the
repeating walk of the repo routes), auth's `caller`, then the server's `rateLimits` and `http`; the
first failing test named, the source restored.

18 mutants and a control. 15 were killed at once, and three survived, each answered by a test:

- A09, the App named by its id alone, so a rotated key keeps its tokens: nothing tested how
  `GitHubAccess` names the App. A self-hosted world now replaces the vault's App key and must mint
  anew.
- A16, one count for every caller: the "another stranger" check used a token GitHub refuses, so it
  never reached the count. It now uses a token GitHub takes, and must be asked.
- A17, `lookups` as loose as `app`: the stranger test read its bound from `POLICIES`, and the
  allowance table's test was not among the suites. Both now say ten.

The control survived.

| ID  | File                    | Mutant                           | Killed by                                                                                                                                                                  |
| --- | ----------------------- | -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A01 | github: auth/Tokens.ts  | renewed only at expiry           | test/installationTokens.test.ts > an installation's tokens, kept > the cache holds every property                                                                          |
| A02 | github: auth/Tokens.ts  | a 404 not remembered             | test/installationTokens.test.ts > an installation's tokens, kept > the cache holds every property                                                                          |
| A03 | github: auth/Tokens.ts  | one token for every installation | test/installationTokens.test.ts > an installation's tokens, kept > the cache holds every property                                                                          |
| A04 | github: auth/Tokens.ts  | tokens kept across Apps          | test/installationTokens.test.ts > an installation's tokens, kept > the cache holds every property                                                                          |
| A05 | github: auth/Tokens.ts  | no cap                           | test/installationTokens.test.ts > an installation's tokens, kept > holds at most its cap of installations: the oldest goes first                                           |
| A06 | github: auth/Tokens.ts  | a token minted per request       | test/installationTokens.test.ts > an installation's tokens, kept > the cache holds every property                                                                          |
| A07 | handlers: repoGitHub.ts | withInstallation not counted     | test/appBudget.test.ts > the App's credential, bounded per caller > a workspace's repo config read again and again: one token, then 429, the App not asked                 |
| A08 | handlers: repoGitHub.ts | counted after the App is asked   | test/appBudget.test.ts > the App's credential, bounded per caller > a workspace's repo config read again and again: one token, then 429, the App not asked                 |
| A09 | handlers: repoGitHub.ts | the App named by its id alone    | **survived** first; test/appBudget.test.ts > the App's credential, bounded per caller > the App's key replaced: none of the old key's tokens used                          |
| A10 | auth: caller.ts         | lookups not counted              | test/appBudget.test.ts > the App's credential, bounded per caller > a stranger's token on a repo MergeLoop is not on: the App asked ten times a minute                     |
| A11 | auth: caller.ts         | repoAdminNow not counted         | test/appBudget.test.ts > the App's credential, bounded per caller > a repo turned on again and again by its admin: the App asked 30 times a minute                         |
| A12 | auth: caller.ts         | a lookup counted after it        | test/appBudget.test.ts > the App's credential, bounded per caller > a stranger's token on a repo MergeLoop is not on: the App asked ten times a minute                     |
| A13 | auth: appBudget.ts      | the limiter down lets it through | test/appBudget.test.ts > the App's credential, bounded per caller > the limiter down: 503, Retry-After 10, the App not asked                                               |
| A14 | auth: appBudget.ts      | a lookup told it is an app call  | test/appBudget.test.ts > the App's credential, bounded per caller > a stranger's token on a repo MergeLoop is not on: the App asked ten times a minute                     |
| A15 | auth: appBudget.ts      | a 429 without Retry-After        | test/appBudget.test.ts > the App's credential, bounded per caller > a stranger's token on a repo MergeLoop is not on: the App asked ten times a minute                     |
| A16 | auth: appBudget.ts      | one count for every caller       | **survived** first; test/appBudget.test.ts > the App's credential, bounded per caller > a stranger's token on a repo MergeLoop is not on: the App asked ten times a minute |
| A17 | auth: Limiter.ts        | a stranger as loose as a member  | **survived** first; test/limiter.test.ts > the limiter > the allowances: writes that call a shared service, a sign-in's polls, v1 at the Rust's rate, the App's credential |
| A18 | api: Errors.ts          | auth's 429 loses its Retry-After | test/appBudget.test.ts > the App's credential, bounded per caller > a stranger's token on a repo MergeLoop is not on: the App asked ten times a minute                     |
| C00 | github: auth/Tokens.ts  | control                          | control: survives                                                                                                                                                          |

## The limiter, round 3: one person from the day it ships, the rule's reads bounded

`~/.t3/scratch/rate-limit-author-r3/mutate440.py`: the review's eleven survivors (MA), then mine of
what this round changed (N). Each alone, `vitest run --bail 1` over github's `owner` and `user`,
the vault, workspace's `sessions`, auth's `userId`, `recheck`, `caller` and `signIn`, the
server's `rateLimits`, handlers' `limiter`, `limits`, `ownerSource`, `ownerFixtures` and
`ownerRoutes`, then the owner walk; the first failing test named, the source restored.

All 22 mutants were killed and the control survived. The review's survivors were answered
first by tests:

- the session's id at sign-in, at a check, and gained at a check (MA7, MA8);
- the listing's rows validated through the read the rule calls (MA2a, MA2b);
- a page without its count (MA1), and a plain 403 on the listing (MA3), in the walk;
- `/api/v1`'s internal error logged (MA4);
- the keyed digest's separator and current key (MA5, MA6);
- namespaces by origin alone, and never 0 (MA10, MA11).

| ID   | File                   | Mutant                                        | Killed by                                                                                                                                                   |
| ---- | ---------------------- | --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| MA1  | github: user/owner.ts  | a page without its count read                 | test/ownerWalk.test.ts > the owner rule, walked > settings.setRepoDefaults: as each kind, as the rule says                                                  |
| MA2a | github: user/owner.ts  | any members value taken                       | test/owner.test.ts > the installation, as the App reads it > an answer GitHub would not send fails: another id, a members value, a type                     |
| MA2b | github: user/owner.ts  | an account id of 0 taken                      | test/owner.test.ts > the installation, as the App reads it > an answer GitHub would not send fails: another id, a members value, a type                     |
| MA3  | handlers: owners.ts    | a plain 403 on the listing read as not listed | test/ownerWalk.test.ts > the owner rule, walked > settings.setRepoDefaults: as each kind, as the rule says                                                  |
| MA4  | handlers: v1.ts        | v1's internal error unlogged                  | test/limits.test.ts > /api/v1, an internal error > is logged with its reason, and answered 500 with the allowance said                                      |
| MA5  | vault: crypto.ts       | label and data run together                   | test/crypto.test.ts > keyedDigest > a name only the master key's holder can make: stable, keyed, labelled, 32 hex                                           |
| MA6  | vault: Vault.ts        | the oldest key's digest                       | test/vault.test.ts > keyedDigest > is the current key's, the first in the ring: a rotation moves every name                                                 |
| MA7  | auth: signIn.ts        | sign-in keeps no id                           | test/userId.test.ts > a session's GitHub user id > sign-in keeps the id GitHub gave                                                                         |
| MA8  | auth: sessions.ts      | the check drops the id                        | test/userId.test.ts > a session's GitHub user id > a session made before sessions kept it gains it at its next check                                        |
| MA10 | server: RateLimits.ts  | namespaces blind to the origin                | test/rateLimits.test.ts > the Worker's rate-limit bindings > gives two hosts on one path other namespaces, and every id a positive integer                  |
| MA11 | server: RateLimits.ts  | a namespace of 0                              | test/rateLimits.test.ts > the Worker's rate-limit bindings > gives two hosts on one path other namespaces, and every id a positive integer                  |
| N01  | github: user/owner.ts  | past the bound read on                        | test/owner.test.ts > the installation, as the user's own token lists it > past MAX_INSTALLATION_PAGES pages, as the first page counts: one request, no more |
| N02  | github: user/owner.ts  | SAML's partial results ignored                | test/owner.test.ts > the installation, as the user's own token lists it > SAML's partial results, and it not listed: SsoPartial, never not listed           |
| N03  | github: user/owner.ts  | a short list read as the end                  | test/owner.test.ts > the installation, as the user's own token lists it > a list without its count, or short of it, fails: never read as not listed         |
| N04  | handlers: owners.ts    | partial results as not listed                 | test/ownerWalk.test.ts > the owner rule, walked > settings.setRepoDefaults: as each kind, as the rule says                                                  |
| N05  | handlers: owners.ts    | no deadline to speak of                       | test/ownerSource.test.ts > the rule's reads within RULE_DEADLINE_MS > pages each slower than nothing, together past 30 seconds: 502, nothing written        |
| N06  | handlers: owners.ts    | no token, GitHub asked anyway                 | test/ownerFixtures.test.ts > the owner rule got subtly wrong > the token opened first and /user's 403 a refusal                                             |
| N07  | auth: sessions.ts      | a session made before gains no id             | test/userId.test.ts > a session's GitHub user id > a session made before sessions kept it gains it at its next check                                        |
| N08  | workspace: Sessions.ts | the store keeps no id gained                  | test/sessions.test.ts > Sessions > aUsersGitHubIdIsKeptWithTheirSession                                                                                     |
| N09  | github: user/asUser.ts | sign-in's bound not the rule's                | test/userId.test.ts > the bound on a user's installations > past it at sign-in: told so, in words, and no session made                                      |
| N10  | auth: signIn.ts        | past the bound at sign-in: internal           | test/userId.test.ts > the bound on a user's installations > past it at sign-in: told so, in words, and no session made                                      |
| N11  | handlers: Limiter.ts   | the policy left out of a binding's key        | test/limiter.test.ts > the limiter > on bindings: the documented answer counts, and nothing else does                                                       |
| C00  | github: user/owner.ts  | control                                       | control: survives                                                                                                                                           |

## The App's credential, round 2: a sign-in's trade, the App kept, only GitHub's 404 remembered

`~/.t3/scratch/rate-limit-author-r3/mutate473.py`: the review's survivors (MB) and wrong
implementations, then mine of what this round changed (R). The wrong implementations are W1
(MB9 with MB10), W2 (MB4) and W3 (MB6). Each alone, `vitest run --bail 1` over github's
`installationTokens` and `auth`, workspace's `sessions`, auth's `signInBound`, `signIn`, `caller` and
`consent`, the server's `rateLimits`, handlers' `limiter`, then `appBudget`; the first failing test
named, the source restored.

19 mutants and a control. 17 were killed at once. R08 (an expired state taken) was answered by a
test; R13 (sign-ins loosely bounded) was killed once the allowance table's test ran unfiltered.

R04 survives. With it, the per-request `Installations` builds its own token store on each
request, yet the test that reads an installation's repositories three times sees one mint. The
`Api` built on the first request is reused, so the stores built later are never asked for a
token. I did not find why. The change passes the kept tokens to `Installations` explicitly,
so it does not depend on that reuse. The control survived.

| ID   | File                                   | Mutant                                          | Killed by                                                                                                                                                                            |
| ---- | -------------------------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| MB3  | github: auth/Tokens.ts                 | a stale refusal forgets the new token           | test/installationTokens.test.ts > an installation's tokens, kept: what is used stays > a token refused after it was replaced: the new one is kept                                    |
| MB4  | github: auth/Tokens.ts                 | any mint failure remembered as gone             | test/installationTokens.test.ts > an installation's tokens, kept: what is used stays > only GitHub's 404 is remembered: a 500, a 429 or a 403 is asked again                         |
| MB6  | auth: caller.ts                        | a lookup charged when the installation is known | test/appBudget.test.ts > the App's credential, each use counted once and only where it is spent > a repo the caller's check already knows asks the App nothing, and spends no lookup |
| MB8  | auth: caller.ts                        | the app allowance spent before the admin check  | test/appBudget.test.ts > the App's credential, bounded per caller > a repo turned on again and again by its admin: the App asked 30 times a minute                                   |
| MB9  | auth: appBudget.ts                     | a key unscoped                                  | test/signInBound.test.ts > an address, as a key > a digest only the deployment can make, within it; never the address itself                                                         |
| MB10 | auth: appBudget.ts                     | a token itself a key                            | test/appBudget.test.ts > the App's credential, each use counted once and only where it is spent > a key is the deployment's and the caller's, never a token as sent                  |
| R01  | github: auth/Tokens.ts                 | the first kept evicted, not the least used      | test/installationTokens.test.ts > an installation's tokens, kept: what is used stays > past its cap, the least recently used goes, not the first kept                                |
| R02  | github: auth/Tokens.ts                 | the App made every request                      | test/installationTokens.test.ts > the App, kept > made once for its key; another key, another App, its tokens apart                                                                  |
| R03  | handlers: repoGitHub.ts                | the key itself a name                           | test/appBudget.test.ts > the name the App's tokens are kept under > a digest of the App's id and key: never the key, another for another key                                         |
| R04  | github: installations/Installations.ts | the installations' reads mint their own         | **survived**: see below                                                                                                                                                              |
| R05  | auth: signIn.ts                        | sign-ins uncounted                              | test/signInBound.test.ts > a sign-in's trade with GitHub > an address's sign-ins a minute, bounded; another address's are its own                                                    |
| R06  | auth: signIn.ts                        | a sign-in traded again                          | test/signInBound.test.ts > a sign-in's trade with GitHub > once a sign-in: its callback sent again trades nothing                                                                    |
| R07  | auth: signIn.ts                        | any state taken                                 | test/signInBound.test.ts > a sign-in's trade with GitHub > a state this server did not start trades nothing, however the cookie matches                                              |
| R08  | auth: signIn.ts                        | an expired state taken                          | **survived** first; test/signInBound.test.ts > a sign-in's trade with GitHub > a sign-in past its ten minutes trades nothing                                                         |
| R09  | auth: appBudget.ts                     | an address itself a key                         | test/signInBound.test.ts > an address, as a key > a digest only the deployment can make, within it; never the address itself                                                         |
| R10  | auth: http.ts                          | auth's refusal without Retry-After              | test/signInBound.test.ts > a sign-in's trade with GitHub > an address's sign-ins a minute, bounded; another address's are its own                                                    |
| R11  | auth: signIn.ts                        | a limited sign-in redirected                    | test/signInBound.test.ts > a sign-in's trade with GitHub > an address's sign-ins a minute, bounded; another address's are its own                                                    |
| R12  | workspace: Sessions.ts                 | a used sign-in used again                       | test/sessions.test.ts > Sessions > aSignInIsUsedOnceWhileItLastsAndItsMarkIsSweptAfter                                                                                               |
| R13  | auth: Limiter.ts                       | sign-ins loosely bounded                        | **survived** first; test/limiter.test.ts > the limiter > the allowances: writes that call a shared service, a sign-in's polls, v1 at the Rust's rate, the App's credential           |
| C00  | github: auth/Tokens.ts                 | control                                         | control: survives                                                                                                                                                                    |

## The App's credential, round 3: one network one caller, each installation its own clients

`~/.t3/scratch/rate-limit-author-r3/mutate473r4.py`: mutants of the closure check's three fixes,
and R04 again. Each alone, `vitest run --bail 1` over auth's `network` and `signInBound`,
workspace's `sessions` and `migrations`, github's `installationTokens`, handlers' `appBudget`
(the bounds, the kept tokens, the limiter down, each installation's token), then the server's
unit tests; the first failing test named, the source restored.

R04, which survived last round, is corrected here. Last round's section said the `Api` built on
the first request was reused for reasons not found; the closure check found them. Effect reuses a
layer an enclosing `provide` built: `withInstallation`'s clients had built `Api.layer` for
installation `id`'s token, so `Installations` took that `Api` for every installation, and its
`tokens` option was never read. A call for installation 2 from installation 1's scope carried
installation 1's token. Both builds are now `local` to their call. With that, R04 is killed by
the test that reads three times and mints once.

12 mutants and a control. 11 were killed at once. Q11 (`withInstallation`'s clients taken from
an enclosing scope) survived until the nested call's test also called through those clients.
The control survived. Not run, as equivalent in the code as it stands:

- `local` on the App's builds (`withInstallation`, `caller.installationNow`): each builds a new
  layer value, so nothing is reused;
- `local` on the crons' `Installations` and `Hooks`: nothing encloses them that builds either.

| ID  | File                                   | Mutant                                        | Killed by                                                                                                                                                                           |
| --- | -------------------------------------- | --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Q01 | auth: network.ts                       | an IPv6 address counted whole                 | test/network.test.ts > networkOf > an IPv6 address is its /64: any interface of one network is one caller                                                                           |
| Q02 | auth: network.ts                       | a mapped IPv4 address counted as IPv6         | test/network.test.ts > networkOf > an IPv4 address carried in IPv6 is that IPv4 address                                                                                             |
| Q03 | auth: network.ts                       | a zone kept                                   | test/network.test.ts > networkOf > an IPv6 address is its /64: any interface of one network is one caller                                                                           |
| Q04 | auth: network.ts                       | `::` standing for nothing                     | test/network.test.ts > networkOf > anything else is no address                                                                                                                      |
| Q05 | auth: network.ts                       | an octet with a leading zero taken            | test/network.test.ts > networkOf > anything else is no address                                                                                                                      |
| Q06 | auth: appBudget.ts                     | the address, not its network                  | test/signInBound.test.ts > one network, one count > an IPv6 network's addresses are one caller: its eleventh sign-in a minute waits                                                 |
| Q07 | auth: signIn.ts                        | the limiter down redirected                   | test/signInBound.test.ts > the limiter down at sign-in > 503 with Retry-After 10, nothing traded, the sign-in's cookies kept                                                        |
| Q08 | auth: signIn.ts                        | a state any deployment with the key takes     | test/signInBound.test.ts > a sign-in state, the deployment's own > a state another deployment signed, with the same key, trades nothing here                                        |
| Q09 | workspace: Migrations.ts               | sign-ins pruned by a scan                     | test/sessions.test.ts > Sessions > signInsArePrunedByTheirExpiryIndexSixteenAUse                                                                                                    |
| Q10 | github: installations/Installations.ts | an installation's Api from an enclosing scope | test/appBudget.test.ts > a call for an installation carries that installation's token > from one installation's scope, another's call carries the other's token                     |
| Q11 | handlers: repoGitHub.ts                | clients from an enclosing scope               | **survived** first; test/appBudget.test.ts > a call for an installation carries that installation's token > from one installation's scope, another's call carries the other's token |
| R04 | github: installations/Installations.ts | the installations' reads mint their own       | **survived** last round; test/appBudget.test.ts > the App's reads of its installations > take the kept token: one mint across requests, not one a request                           |
| C00 | auth: network.ts                       | control                                       | control: survives                                                                                                                                                                   |
