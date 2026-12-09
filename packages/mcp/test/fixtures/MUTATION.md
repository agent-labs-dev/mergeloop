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
