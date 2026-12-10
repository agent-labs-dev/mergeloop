# Mutation pass

49 mutants of the derivations, the MCP server's call path, the refusals and the table's walk,
each run against `@mergeloop/api` and `@mergeloop/mcp`'s tests (`--bail=1`), one at a time.
First pass: 38 killed, 9 survived, 2 not applied (Biome had rewrapped their lines; rerun with
the lines as they are). Every survivor but one was a missing test, now written (`units.test.ts`,
and in `walk.test.ts` and `protocol.test.ts`); rerun, each is killed.

| #   | File          | Mutant                                    | Outcome                                           |
| --- | ------------- | ----------------------------------------- | ------------------------------------------------- |
| 1   | `Listing.ts`  | pathArgs keeps :name as an argument       | killed (mcp)                                      |
| 2   | `Listing.ts`  | isInt inverted                            | survived → killed by the tests added for it       |
| 3   | `Listing.ts`  | a nullable single member is not unwrapped | killed (mcp)                                      |
| 4   | `Listing.ts`  | integer and number swapped                | killed (mcp)                                      |
| 5   | `Listing.ts`  | optionality inverted                      | killed (mcp)                                      |
| 6   | `Listing.ts`  | GET reads its body, others their query    | killed (mcp)                                      |
| 7   | `Listing.ts`  | takesRepo needs both                      | killed (mcp)                                      |
| 8   | `Listing.ts`  | workspace never required                  | killed (mcp)                                      |
| 9   | `Listing.ts`  | destructive is writes                     | killed (mcp)                                      |
| 10  | `Listing.ts`  | a body argument optional                  | killed (mcp)                                      |
| 11  | `Listing.ts`  | reads says destructiveHint                | killed (mcp)                                      |
| 12  | `Listing.ts`  | an enum of a mixed union                  | survived → killed by the tests added for it       |
| 13  | `Listing.ts`  | no description                            | skipped (text) → killed by the tests added for it |
| 14  | `Json.ts`     | a prefix sorts after                      | survived → killed by the tests added for it       |
| 15  | `Json.ts`     | keys unsorted                             | killed (mcp)                                      |
| 16  | `Json.ts`     | undefined written                         | survived → killed by the tests added for it       |
| 17  | `Call.ts`     | workspace always required                 | killed (mcp)                                      |
| 18  | `Call.ts`     | arrays taken as objects                   | killed (mcp)                                      |
| 19  | `Call.ts`     | a bad repo passes                         | killed (mcp)                                      |
| 20  | `Call.ts`     | owner and name swapped                    | killed (mcp)                                      |
| 21  | `Call.ts`     | repo wins over workspace                  | killed (mcp)                                      |
| 22  | `Call.ts`     | query in reverse order                    | survived: equivalent (below)                      |
| 23  | `Call.ts`     | path value not encoded                    | survived → killed by the tests added for it       |
| 24  | `Call.ts`     | a body argument sent wrapped              | killed (mcp)                                      |
| 25  | `Call.ts`     | no Done.                                  | killed (mcp)                                      |
| 26  | `Call.ts`     | refusal kind dropped                      | killed (mcp)                                      |
| 27  | `Call.ts`     | any status with Retry-After is a limit    | survived → killed by the tests added for it       |
| 28  | `Call.ts`     | a zero wait                               | killed (mcp)                                      |
| 29  | `Call.ts`     | internal text                             | killed (mcp)                                      |
| 30  | `Call.ts`     | a boolean refused in a URL                | killed (mcp)                                      |
| 31  | `Server.ts`   | oldest version by default                 | killed (mcp)                                      |
| 32  | `Server.ts`   | bearer untrimmed                          | killed (mcp)                                      |
| 33  | `Server.ts`   | +json refused                             | killed (mcp)                                      |
| 34  | `Server.ts`   | a null id is a notification               | killed (mcp)                                      |
| 35  | `Server.ts`   | resource metadata path                    | killed (mcp)                                      |
| 36  | `Server.ts`   | no arguments is null                      | killed (mcp)                                      |
| 37  | `Server.ts`   | refusal slot ignored                      | killed (mcp)                                      |
| 38  | `Server.ts`   | GET /mcp 404                              | killed (mcp)                                      |
| 39  | `Server.ts`   | an unknown bearer passes                  | killed (mcp)                                      |
| 40  | `Errors.ts`   | may_not_push a 409                        | survived → killed by the tests added for it       |
| 41  | `Errors.ts`   | refusal not told                          | killed (mcp)                                      |
| 42  | `Errors.ts`   | a bad query a 422                         | survived → killed by the tests added for it       |
| 43  | `Errors.ts`   | internal reason shown                     | skipped (text) → killed by the tests added for it |
| 44  | `Errors.ts`   | no Retry-After                            | killed (mcp)                                      |
| 45  | `Agent.ts`    | no agent read                             | killed (api)                                      |
| 46  | `Agent.ts`    | exempt routes as tools                    | killed (api)                                      |
| 47  | `Agent.ts`    | body argument lost                        | killed (api)                                      |
| 48  | `Agent.ts`    | a path description                        | killed (api)                                      |
| 49  | `Handlers.ts` | every route to the first handler          | killed (mcp)                                      |

## Equivalent

**22, `Call.ts`: a GET tool call writes its query in another order.** The Rust writes the query
in the order a `serde_json::Map` iterates, sorted by key, and so does `toolRequest`. The order is
the order of an in-process request that no one outside the process sees: the route reads its
query into a struct by name (serde's `Query` in the Rust, the endpoint's query schema here), so
no order of distinct keys can change what the route decodes, does or answers. A duplicate key
cannot arise, as the arguments are a JSON object's keys. No observable difference: equivalent.

# Round 2

## The review's survivors

The review's mutants that still had code after round 2's changes, written as it described them
and run against `@mergeloop/mcp`, `@mergeloop/api` and `@mergeloop/server` (unit): each killed.
The rest of its list went with the code they mutated (the URL the call built, its encoding).

| #   | File         | Mutant                                 | Outcome      |
| --- | ------------ | -------------------------------------- | ------------ |
| 101 | `Call.ts`    | the refusal branch of the call's error | killed (mcp) |
| 102 | `Server.ts`  | a request without jsonrpc 2.0 refused  | killed (mcp) |
| 103 | `Server.ts`  | bearer in any case                     | killed (mcp) |
| 104 | `Errors.ts`  | 429 mapped wrongly                     | killed (api) |
| 105 | `Errors.ts`  | 502 mapped wrongly                     | killed (api) |
| 106 | `Wire.ts`    | installation id 0 refused              | killed (mcp) |
| 107 | `Wire.ts`    | a repo segment with a slash            | killed (mcp) |
| 108 | `Api.ts`     | QueuePull.priority null refused        | killed (api) |
| 109 | `OAuth.ts`   | the token endpoint's code required     | killed (api) |
| 110 | `Listing.ts` | the nested integer check               | killed (mcp) |
| 111 | `Listing.ts` | the single-literal branch              | killed (mcp) |

## This round's changes

38 mutants of what round 2 changed: the dispatch by identity, the call's input, the body checks,
the path and query numbers, the sealed annotation, `unlisted`, and the Worker's stand-ins. First
pass: 34 killed, 4 survived, each a missing test, written (a group built for another API, an
`application/x-json` body, a `-0` workspace, a public URL with a trailing slash) and killed on
rerun. No equivalent.

| #   | File         | Mutant                         | Outcome                                    |
| --- | ------------ | ------------------------------ | ------------------------------------------ |
| 1   | `Server.ts`  | Dispatch: no identity guard    | survived → killed by the test added for it |
| 2   | `Server.ts`  | Dispatch: the next route       | killed (mcp)                               |
| 3   | `Server.ts`  | not found is a 500             | killed (mcp)                               |
| 4   | `Server.ts`  | query not handed over          | killed (mcp)                               |
| 5   | `Server.ts`  | params not handed over         | killed (mcp)                               |
| 6   | `Server.ts`  | caller's token dropped         | killed (mcp)                               |
| 7   | `Server.ts`  | body not set                   | killed (mcp)                               |
| 8   | `Server.ts`  | the first group                | killed (mcp)                               |
| 9   | `Call.ts`    | owner and name swapped         | killed (mcp)                               |
| 10  | `Call.ts`    | path argument left in the rest | killed (mcp)                               |
| 11  | `Call.ts`    | repo left in the rest          | killed (mcp)                               |
| 12  | `Call.ts`    | any value in a query           | killed (mcp)                               |
| 13  | `Call.ts`    | a string trimmed               | killed (mcp)                               |
| 14  | `Call.ts`    | own required args not checked  | killed (mcp)                               |
| 15  | `Call.ts`    | Retry-After 30s                | killed (mcp)                               |
| 16  | `Call.ts`    | Retry-After past u64           | killed (mcp)                               |
| 17  | `Call.ts`    | 300 a success                  | killed (mcp)                               |
| 18  | `Errors.ts`  | a form read as JSON            | killed (mcp)                               |
| 19  | `Errors.ts`  | optional body undetected       | killed (mcp)                               |
| 20  | `Errors.ts`  | any type +json                 | killed (mcp)                               |
| 21  | `Errors.ts`  | json anywhere in the subtype   | survived → killed by the test added for it |
| 22  | `Errors.ts`  | null body as no body           | killed (mcp)                               |
| 23  | `Errors.ts`  | syntax a 422                   | killed (mcp)                               |
| 24  | `Errors.ts`  | form content type unchecked    | killed (mcp)                               |
| 25  | `Errors.ts`  | path rejection a 404           | killed (mcp)                               |
| 26  | `Errors.ts`  | 503 an internal error          | killed (api)                               |
| 27  | `Errors.ts`  | Retry-After 0                  | killed (api)                               |
| 28  | `Errors.ts`  | body unchecked                 | killed (mcp)                               |
| 29  | `Errors.ts`  | no body read as empty          | killed (mcp)                               |
| 30  | `Wire.ts`    | a sign on a u64                | survived → killed by the test added for it |
| 31  | `Wire.ts`    | no upper bound                 | killed (mcp)                               |
| 32  | `Wire.ts`    | no carry past 2^53             | killed (mcp)                               |
| 33  | `Agent.ts`   | a forged annotation counts     | killed (api)                               |
| 34  | `Listing.ts` | unlisted fields listed         | killed (mcp)                               |
| 35  | `Agent.ts`   | unlisted dropped               | killed (mcp)                               |
| 36  | `Http.ts`    | no caller a 403                | killed (server)                            |
| 37  | `Http.ts`    | public URL untrimmed           | survived → killed by the test added for it |
| 38  | `Errors.ts`  | +json not normalized           | killed (mcp)                               |

# Round 3

35 mutants of what round 3 changed: the guard's every check, the tool call's mark and request,
`serve`'s check, `mime`'s parse, the form's prefix, the content types handed the decoder, the body
limit, `OutOfRange`, the dev installation, the public URL, and the drift check. Each run against
`@mergeloop/mcp`, `@mergeloop/api` and `@mergeloop/server` (unit). First pass: 28 killed, 7
survived. Five were missing tests, written (a handler under a twin endpoint, a route under a
prefix, a route built for one endpoint in another's place, a GET's content type, `OutOfRange`
in the typed client) and killed on rerun. Two are equivalent.

| #   | File           | Mutant                                  | Outcome                                    |
| --- | -------------- | --------------------------------------- | ------------------------------------------ |
| 1   | `Server.ts`    | guard: lengths unchecked                | killed (mcp)                               |
| 2   | `Server.ts`    | guard: method unchecked                 | killed (mcp)                               |
| 3   | `Server.ts`    | guard: path unchecked                   | killed (mcp)                               |
| 4   | `Server.ts`    | guard: handler's name unchecked         | survived: equivalent (below)               |
| 5   | `Server.ts`    | guard: endpoint not the table's         | survived → killed by the test added for it |
| 6   | `Server.ts`    | guard: prefix unchecked                 | survived → killed by the test added for it |
| 7   | `Server.ts`    | guard: duplicates unchecked             | survived: equivalent (below)               |
| 8   | `Server.ts`    | guard: a broken group's good pairs kept | killed (mcp)                               |
| 9   | `Server.ts`    | display URL keeps dots                  | killed (mcp)                               |
| 10  | `Server.ts`    | request URL the template                | killed (mcp)                               |
| 11  | `Server.ts`    | a body on a GET                         | survived → killed by the test added for it |
| 12  | `Server.ts`    | catchCause removed                      | killed (mcp)                               |
| 13  | `Handlers.ts`  | serve: the call's endpoint unchecked    | killed (mcp)                               |
| 14  | `Handlers.ts`  | serve: the route's endpoint unchecked   | survived → killed by the test added for it |
| 15  | `Handlers.ts`  | serve: no check                         | killed (mcp)                               |
| 16  | `Call.ts`      | mark: no tool name                      | killed (mcp)                               |
| 17  | `Errors.ts`    | mime: + first in the subtype a suffix   | killed (mcp)                               |
| 18  | `Errors.ts`    | mime: parameters unchecked              | killed (mcp)                               |
| 19  | `Errors.ts`    | mime: case kept                         | killed (mcp)                               |
| 20  | `Errors.ts`    | form: exact type                        | killed (mcp)                               |
| 21  | `Errors.ts`    | form: type not normalised               | killed (mcp)                               |
| 22  | `Errors.ts`    | json: type not normalised               | killed (mcp)                               |
| 23  | `Errors.ts`    | too large a defect                      | killed (mcp)                               |
| 24  | `Errors.ts`    | limit 4 MiB                             | killed (mcp)                               |
| 25  | `Errors.ts`    | route's own limit ignored               | killed (mcp)                               |
| 26  | `Wire.ts`      | no negative carry                       | killed (mcp)                               |
| 27  | `Wire.ts`      | OutOfRange written as 0                 | survived → killed by the test added for it |
| 28  | `Wire.ts`      | bool takes 1 and 0                      | killed (mcp)                               |
| 29  | `Dev.ts`       | dev installation takes +                | killed (server)                            |
| 30  | `Listing.ts`   | OutOfRange an argument type             | killed (mcp)                               |
| 31  | `PublicUrl.ts` | public URL defaults everywhere          | killed (server)                            |
| 32  | `PublicUrl.ts` | public URL untrimmed                    | killed (server)                            |
| 33  | `views.ts`     | drift: a core type not hashed           | killed (api)                               |
| 34  | `views.ts`     | drift: multi-line attributes not joined | killed (api)                               |
| 35  | `views.ts`     | drift: comments kept                    | killed (api)                               |

## Equivalent

**4, `Server.ts`: the guard does not check a handler's name is its endpoint's identifier.** It
still checks `group.endpoints[name] === endpoint`: the handler's endpoint is the very one the table
holds under that name. `HttpApiGroup.add` keys each endpoint by its identifier, so in any group of
the table `group.endpoints[k].identifier === k`, and the second check implies the first. Only a
forged table, not a forged service, could tell them apart, and the guard reads the table as given.
The perturbation that renames a handler (`handler i under another name`) is refused by the second
check, so no call reaches another route either way.

**7, `Server.ts`: the guard does not refuse a method and path seen twice.** Every endpoint it pairs
is the table's own, under its own key, and a `Map`'s keys are unique, so no endpoint is paired
twice. Two distinct endpoints of one group never share a method and path: `HttpApiBuilder.layer`
refuses to mount such a table, and the Worker mounts this one (`apps/server`'s tests). So the check
can never be the one that refuses: no input reaches a different outcome.
