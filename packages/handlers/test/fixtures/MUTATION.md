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
