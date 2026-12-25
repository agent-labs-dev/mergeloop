# The mount's mutation pass

Each mutant was applied alone to the source, the tests of its package run, and the source
restored: `packages/store` (`vitest run`), `apps/server` (`vitest run --project unit --project
memory`), `packages/workspace` (`test/redeliveries.test.ts`), `packages/discovery`
(`test/holding.test.ts`).

## Round 3

35 mutants over round 3's code: 32 killed, 3 argued equivalent below. The first run left nine
survivors; six were missing tests, now written: B6 and B8 (`readBody` at its edges: 25 MiB taken
and the byte past it refused by the route itself, not left to `receive`; a body reaching the
isolate's bound taken and the byte past it refused, both called directly, as a request's chunks
are the platform's to cut), B7 (a body one byte past its length cancelled as it comes), B9 (a
request answered gives its bytes back), S4 (a sweep that outlives its hold fails its writes
while the next still holds it: a holder shared between runs would pass the guard), DR2 (a
drain's limit and its release's bound end within its hold).

| id  | file                        | mutant                                                   | result     |
| --- | --------------------------- | -------------------------------------------------------- | ---------- |
| B1  | `Webhooks.ts`               | a signature of 63 or 65 hex digits taken                 | killed     |
| B2  | `Webhooks.ts`               | a signature with text around it taken                    | killed     |
| B3  | `Webhooks.ts`               | no signature form checked                                | killed     |
| B4  | `Webhooks.ts`               | a ten-digit length answered 400                          | killed     |
| B5  | `Webhooks.ts`               | the ten-digit fast path at eleven                        | equivalent |
| B6  | `Webhooks.ts`               | the 25 MiB limit one byte late in the route              | killed     |
| B7  | `Webhooks.ts`               | a body one byte past its length read on                  | killed     |
| B8  | `Webhooks.ts`               | the in-flight bound checked without the chunk that comes | killed     |
| B9  | `Webhooks.ts`               | a request's bytes never given back                       | killed     |
| B10 | `Webhooks.ts`               | bytes never counted in flight                            | killed     |
| B11 | `Webhooks.ts`               | a refused body's stream not cancelled                    | killed     |
| B12 | `Webhooks.ts`               | a body short of its length taken                         | killed     |
| B13 | `Webhooks.ts`               | only the first chunk kept                                | killed     |
| B14 | `Webhooks.ts`               | 96 MiB in flight                                         | killed     |
| T1  | `Webhooks.ts`               | a budget of 11 seconds                                   | killed     |
| T2  | `Webhooks.ts`               | each step given the whole budget                         | killed     |
| T3  | `Webhooks.ts`               | the secret's stall named the body's, 408                 | killed     |
| T4  | `Webhooks.ts`               | the body's stall answered 503                            | killed     |
| T5  | `Webhooks.ts`               | the in-flight refusal not logged                         | killed     |
| T6  | `Webhooks.ts`               | `receive` given 30 seconds                               | killed     |
| F1  | `Mount.ts`                  | one at a time for ever                                   | killed     |
| F2  | `Mount.ts`                  | the deadline a nanosecond late                           | killed     |
| F3  | `Mount.ts`                  | the deadline kept after the work ends                    | killed     |
| F4  | `Mount.ts`                  | no deadline set                                          | killed     |
| S1  | `Runs.ts`                   | the sweep's hold a millisecond under its interval        | killed     |
| S2  | `Runs.ts`                   | the sweep's writes unguarded                             | killed     |
| S3  | `Runs.ts`                   | the sweep's release not made interruptible               | equivalent |
| S4  | `Runs.ts`                   | one holder for every sweep                               | killed     |
| G1  | workspace `Redeliveries.ts` | the guard counts any holder                              | killed     |
| G2  | workspace `Redeliveries.ts` | the guard row left behind                                | killed     |
| G3  | workspace `Redeliveries.ts` | every write guarded, unheld ones too                     | killed     |
| DR1 | discovery `drain.ts`        | the drain's release not made interruptible               | equivalent |
| DR2 | discovery `drain.ts`        | the release's bound at 50 seconds                        | killed     |
| A1  | `Delivery.ts`               | an alarm armed where no queue holds                      | killed     |
| C1  | store `Heard.ts`            | `clear` drops older generations too                      | killed     |

### Equivalent

**B5.** `Content-Length` of ten digits or more answers 413 before it is turned into a number.
Mutated, the fast path starts at eleven: a ten-digit length is turned into a number, at least
1,000,000,000, past 25 MiB, and answered 413 all the same; past about 300 digits the number is
`Infinity`, past the limit too. Every input answers as before. The fast path only spares the
conversion.

**S3, DR1.** A release is raced with its bound by `Effect.timeoutOption`, which is `raceFirst`
(`effect/src/internal/effect.ts`), and `raceFirst` runs each contender on a new
`FiberImpl(parent.context)`: a fiber that starts interruptible, whatever the caller's mask, so a
release that never answers is interrupted at the bound with or without `Effect.interruptible`
around it. The tests of a release that never answers (`sweep.test.ts`, discovery's
`holding.test.ts`) end at `RELEASE_MS` either way. The wrapper stays: it says what is meant, and
does not rest on how a race forks.

## Round 2

63 mutants, all killed, none argued equivalent. The first run left nine survivors, each a
missing test, now written: W3 (a body one byte past its length), W9 (work after the response on
the request's clock), W11 (a broken connection is a 500, not a 400), W12 (a `Content-Length`
that is no length), W13 (a secret that cannot be read is a 500), M1 and M2 (one drain after a
delivery at a time, and the next after it ends), R4 (a sweep lets its hold go), R7 (each cron is
its own run).

Round 1's W2 is withdrawn: it was not equivalent (the mutant logged an unhandled defect where
the code answered 413 quietly). The code it mutated, `bodyOf`, is gone; what replaced it is W1,
W2, W3, W4, W11 and W12 below, all killed. Round 1's H3 is withdrawn with the code it mutated.

| id  | file                        | mutant                                                     | result |
| --- | --------------------------- | ---------------------------------------------------------- | ------ |
| H1  | store `Heard.ts`            | a delivery id at 128 bytes counts as none                  | killed |
| H2  | store `Heard.ts`            | an id holding a NUL is kept                                | killed |
| H3  | store `Heard.ts`            | a fact exactly 30 days old is pruned                       | killed |
| H4  | store `Heard.ts`            | 1,001 facts of a kind kept                                 | killed |
| H5  | store `Heard.ts`            | one cap for all kinds                                      | killed |
| H6  | store `Heard.ts`            | past the cap, the newest facts dropped                     | killed |
| H7  | store `Heard.ts`            | a delivery exactly 3 days old is pruned                    | killed |
| H8  | store `Heard.ts`            | 1,001 deliveries kept                                      | killed |
| H9  | store `Heard.ts`            | among deliveries heard at one time, the newest dropped     | killed |
| H10 | store `Heard.ts`            | `applied` is true with no row                              | killed |
| H11 | store `Heard.ts`            | the empty id is recorded                                   | killed |
| H12 | store `Heard.ts`            | PR 0 taken                                                 | killed |
| H13 | store `Heard.ts`            | a label past 1,024 bytes taken                             | killed |
| H14 | store `Heard.ts`            | a head past 256 bytes taken                                | killed |
| H15 | store `Heard.ts`            | a fact heard again keeps its old generation                | killed |
| H16 | store `Heard.ts`            | `clear` drops facts at later generations too               | killed |
| H17 | store `Heard.ts`            | `clear` takes a generation of 0                            | killed |
| H18 | store `Heard.ts`            | facts read by PR, not in the order heard                   | killed |
| H19 | store `Heard.ts`            | a negative `now` taken                                     | killed |
| H20 | store `Heard.ts`            | `keep` without its own transaction                         | killed |
| H21 | store `Heard.ts`            | `clear` counts what it did not drop                        | killed |
| H22 | store `Heard.ts`            | a label's name dropped                                     | killed |
| D1  | server `Delivery.ts`        | another repository's message taken, its own refused        | killed |
| D2  | server `Delivery.ts`        | a delivery applied already applied again                   | killed |
| D3  | server `Delivery.ts`        | the installation of the first message kept, not the latest | killed |
| D4  | server `Delivery.ts`        | a fork PR's head when labeled not kept                     | killed |
| D5  | server `Delivery.ts`        | no wake recorded                                           | killed |
| D6  | server `Delivery.ts`        | an earlier pending alarm moved later                       | killed |
| D7  | server `Delivery.ts`        | a message applied outside a transaction                    | killed |
| D8  | server `Delivery.ts`        | a message's first change not marked                        | killed |
| D9  | server `Delivery.ts`        | no fact kept                                               | killed |
| Q1  | server `RepoQueues.ts`      | repository id 0 addressed                                  | killed |
| Q2  | server `RepoQueues.ts`      | a fraction or NaN addressed                                | killed |
| Q3  | server `RepoQueues.ts`      | an object named by the bare id                             | killed |
| Q4  | server `RepoQueues.ts`      | `status` addressed to another object                       | killed |
| W1  | server `Webhooks.ts`        | no `Content-Length` read as 25 MiB                         | killed |
| W2  | server `Webhooks.ts`        | a `Content-Length` one past 25 MiB read                    | killed |
| W3  | server `Webhooks.ts`        | a body one byte past its length taken                      | killed |
| W4  | server `Webhooks.ts`        | a body short of its length taken                           | killed |
| W5  | server `Webhooks.ts`        | no secret, the body read all the same                      | killed |
| W6  | server `Webhooks.ts`        | a stalled body answered 204                                | killed |
| W7  | server `Webhooks.ts`        | a drain started for a duplicate                            | killed |
| W8  | server `Webhooks.ts`        | a drain started with no asks kept                          | killed |
| W9  | server `Webhooks.ts`        | work after the response off the request's clock            | killed |
| W10 | server `Webhooks.ts`        | work after the response on the request's own context       | killed |
| W11 | server `Webhooks.ts`        | a broken connection answered 400                           | killed |
| W12 | server `Webhooks.ts`        | a `Content-Length` that is no length read                  | killed |
| W13 | server `Webhooks.ts`        | a secret that cannot be read answered 404                  | killed |
| M1  | server `Mount.ts`           | drains after deliveries run at once, any number            | killed |
| M2  | server `Mount.ts`           | after one drain, none ever again                           | killed |
| M3  | server `Mount.ts`           | the drain after a delivery given the cron's 10 minutes     | killed |
| R1  | server `Runs.ts`            | the drain after a delivery holds for 20 minutes            | killed |
| R2  | server `Runs.ts`            | it holds for 60 seconds                                    | killed |
| R3  | server `Runs.ts`            | a sweep runs without the hold                              | killed |
| R4  | server `Runs.ts`            | a sweep keeps its hold after it ends                       | killed |
| R5  | server `Runs.ts`            | the sweep's hold past its interval                         | killed |
| R6  | server `Runs.ts`            | the scan not registered                                    | killed |
| R7  | server `Runs.ts`            | the sweep's cron runs the scan                             | killed |
| R8  | server `Runs.ts`            | every cron fires the first run                             | killed |
| R9  | server `Runs.ts`            | a run stopped at twice its limit                           | killed |
| V1  | server `DevApi.ts`          | the dev routes take repository id 0                        | killed |
| RD1 | workspace `Redeliveries.ts` | a hold taken only after its time has passed, not at it     | killed |
| RD2 | workspace `Redeliveries.ts` | a release by one who no longer holds                       | killed |
| RD3 | workspace `Redeliveries.ts` | `hold` says held when another holds                        | killed |
| DR1 | discovery `drain.ts`        | `drainHolding` holds `HOLD_MS`                             | killed |
