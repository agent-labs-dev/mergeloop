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
| W1  | apps/server Http.ts     | the Worker mounts none of the handlers                    | server: session from D1                                              |
| W2  | apps/server Services.ts | the public URL not passed to `Auth`                       | server: points an MCP client at the sign-in                          |
| W3  | apps/server Secrets.ts  | a deploy falls back to the dev key                        | server: secrets                                                      |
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
