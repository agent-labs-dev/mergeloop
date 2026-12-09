# Membership mutants

Mutants of `src/Membership.ts` (V..) and `src/ForkPin.ts` (P..); the edits are in
`membership-mutants.json`. Each is applied alone, then `test/membershipRows.test.ts` runs, then
the model with `--bail 1`; the source is restored after each and checked byte-identical at the end.

74 mutants, 72 killed, 2 equivalent.

The first pass left 14 alive. 12 were missing tests, each now a row in "the mutants' missing rows"
(or the join row for V46), shown red against its mutant and green against the module:
V01, V06, V09, V29, V31, V33, V36, V38, V45, V46, V53, V61. V46 and V53 got past the model; it now
has a property for each, shown red on its own:

- V53 (in on a closed PR): the model's lane checked the PR's state itself before asking `inQueue`,
  and its rest and lag checks skip reads not open, so nothing asked the module about a closed or
  merged read. The same blind spot covered `nextWriteAt` and `awaitsChecks` on such reads. Now on
  every reachable state, for the fresh read and each pending one not open: not in, no write armed,
  no checks awaited ("in, not open", "a write armed on a PR not open", "awaits checks, not open").
- V46 (a join said as a re-queue): the oracle counted what was said per decision, but checked it
  only for a re-queue ("said once") and for doubles, so a say nothing called for passed. The same
  gap would have let "refused" be said on an answer that was no refusal. Now each event says only
  what it calls for: "requeued" on the last answer of a re-queue, "refused" on a refusal (`said ...
  when nothing called for it`).

Two are equivalent, on a property the model checks in every reachable state:

- V21 (opt-out while an admission is live) and V26 (awaits checks while an admission is live).
  The model checks "a label held past the read that ends it": after any read of an open PR,
  `settlesAt` is null or later than the read's start, so every label the record still holds is
  either pending (held by definition) or answered less than `settle` before the read (held by it).
  An admission is live only while one of its labels is left, so the read holds one: the opt-out's
  `!holds` is already false (V21). The labels an admission holds are trigger on or failed off, so
  `awaitsChecks`' `failed && !trigger` is already false (V26). V17 (a label ending only after
  settle) breaks that property and is caught by it on its own.

| id  | mutant                                       | result                                                                                                                                              |
| --- | -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| V01 | attempts cap ignores the warning             | killed by row "V01: warned at the warning even when the backoff reaches its ceiling sooner"                                                         |
| V02 | pending only when every label is             | killed by row "Addition 5A: a failed layer joined then dropped before its writes keeps failed and its mar"                                          |
| V03 | admission only while its trigger is held     | killed by the model: stdout / test/membershipModel.test.ts > membership model > queued by a person, CI failing: every property on e                 |
| V04 | admission only by failed off                 | killed by the model: stdout / test/membershipModel.test.ts > membership model > queued by a person, CI failing: every property on e                 |
| V05 | a pending label not held                     | killed by the model: stdout / test/membershipModel.test.ts > membership model > queued by a person, CI failing: every property on e                 |
| V06 | held through the settle boundary             | killed by row "V06: a read started exactly settle after the answer says the same before and after it is a"                                          |
| V07 | held without settle                          | killed by row "Addition 5B: a layer dropped for its sibling and labeled again by a person is in after set"                                          |
| V08 | the trigger never held                       | killed by row "Addition 5B: a layer dropped for its sibling and labeled again by a person is in after set"                                          |
| V09 | failed never held                            | killed by row "V09, V29: an ejection whose failed write is refused still awaits checks on a new head"                                               |
| V10 | a decision starts landed                     | killed by row "Addition 5A: a failed layer joined then dropped before its writes keeps failed and its mar"                                          |
| V11 | out always writes failed on                  | killed by the model: stdout / test/membershipModel.test.ts > membership model > queued by a person, CI failing: every property on e                 |
| V12 | out never writes failed                      | killed by row "Addition 5A: a failed layer joined then dropped before its writes keeps failed and its mar"                                          |
| V13 | merged keeps the record                      | killed by row "H1c/H6: a stale open read after the merged read makes no record"                                                                     |
| V14 | closed keeps the decision                    | killed by the model: stdout / test/membershipModel.test.ts > membership model > queued by a person, CI failing: every property on e                 |
| V15 | closed drops the decision whenever read      | killed by the model: stdout / test/membershipModel.test.ts > membership model > queued by a person, CI failing: every property on e                 |
| V16 | closed in the decision's instant drops it    | killed by the model: stdout / test/membershipModel.test.ts > membership model > queued by a person, CI failing: every property on e                 |
| V17 | a label ends only after settle               | killed by row "NEW-6: a fork's record ends like any other"; model alone: a label held past the read that ends it: tick > eject for checks           |
| V18 | a label never ends                           | killed by row "NEW-1: a person taking failed off after an ejection opts out after settle and one read"                                              |
| V19 | an empty decision kept                       | killed by row "NEW-1: a person taking failed off after an ejection opts out after settle and one read"                                              |
| V20 | opt-out while held                           | killed by the model: stdout / test/membershipModel.test.ts > membership model > queued by a person, CI failing: every property on e                 |
| V21 | opt-out while taken in                       | equivalent (above)                                                                                                                                  |
| V22 | opt-out on failed off alone                  | killed by row "NEW-3: a replica lagging past settle lets it in for that read, and the next read heals it"                                           |
| V23 | never opts out                               | killed by row "NEW-1: a person taking failed off after an ejection opts out after settle and one read"                                              |
| V24 | awaits checks on a fork                      | killed by row "NEW-5: a fork is never re-queued by a push"                                                                                          |
| V25 | awaits checks on the failed head             | killed by row "not re-queued on the head that failed"                                                                                               |
| V26 | awaits checks while taken in                 | equivalent (above)                                                                                                                                  |
| V27 | awaits checks not open                       | killed by the model: stdout / test/membershipModel.test.ts > membership model > queued by a person, CI failing: every property on e                 |
| V28 | awaits checks with the trigger on            | killed by the model: stdout / test/membershipModel.test.ts > membership model > queued by a person, CI failing: every property on e                 |
| V29 | awaits checks on the read, nothing held      | killed by row "V09, V29: an ejection whose failed write is refused still awaits checks on a new head"                                               |
| V30 | an older decision's answer ignored           | killed by row "Addition 2C: an older write's answer after a newer decision leaves the newer one pending"                                            |
| V31 | a second answer moves the landing            | killed by row "V31: a second answer for a label already answered does not move when it settles"                                                     |
| V32 | an answer keeps the refusals                 | killed by the model: stdout / test/membershipModel.test.ts > membership model > queued by a person, CI failing: every property on e                 |
| V33 | an answer keeps the wait                     | killed by row "V33: a write GitHub took ends the wait, so the other is due at once"                                                                 |
| V34 | a push takes back a re-queue answered        | killed by row "a re-queue fully written is not taken back by a push"                                                                                |
| V35 | a push to the same head takes it back        | killed by the model: stdout / test/membershipModel.test.ts > membership model > queued by a person, CI failing: every property on e                 |
| V36 | a ref read before the re-queue takes it back | killed by row "V36: a ref read started before the re-queue, showing the old head, does not take it back"                                            |
| V37 | taking a re-queue back drops the mark        | killed by row "NEW-7: the re-queue's failed write landed, its trigger refused, then a push: failed back o"                                          |
| V38 | an ejection keeps the mark before it         | killed by row "V38: an ejection not for checks ends an earlier retry mark"                                                                          |
| V39 | an ejection never marks                      | killed by row "Addition 5A: a failed layer joined then dropped before its writes keeps failed and its mar"                                          |
| V40 | a drop ends the mark                         | killed by row "Addition 5A: a failed layer joined then dropped before its writes keeps failed and its mar"                                          |
| V41 | a join ends the mark at once                 | killed by row "Addition 5A: a failed layer joined then dropped before its writes keeps failed and its mar"                                          |
| V42 | a verdict on a ref read before the decision  | killed by row "H2b: a verdict on a ref read started before the eject changes nothing"                                                               |
| V43 | a verdict without awaiting checks            | killed by row "NEW-5: a fork is never re-queued by a push"                                                                                          |
| V44 | an admission answered keeps the mark         | killed by row "a join that lands ends the mark"                                                                                                     |
| V45 | re-queued said at every answer               | killed by row "V45: a re-queue answered again after an older answer undid it is said once"                                                          |
| V46 | a join said as a re-queue                    | killed by row "a join that lands ends the mark, and is not said as a re-queue (V46)"; model alone: said "requeued" when nothing called for it: join |
| V47 | an older decision's refusal counted          | killed by the model: stdout / test/membershipModel.test.ts > membership model > queued by a person, CI failing: every property on e                 |
| V48 | warned at every refusal past the warning     | killed by row "a refused write is retried at its backoff, warned once, and nextWriteAt arms it"                                                     |
| V49 | warned a refusal late                        | killed by the model: stdout / test/membershipModel.test.ts > membership model > queued by a person, CI failing: every property on e                 |
| V50 | a refusal retried at once                    | killed by row "a rate limit waits until it lifts, and never shortens a backoff"                                                                     |
| V51 | a lost answer retried at once                | killed by row "a write whose answer is lost is sent again only after settle"                                                                        |
| V52 | a rate limit shortens the wait               | killed by row "a rate limit waits until it lifts, and never shortens a backoff"                                                                     |
| V53 | in, not open                                 | killed by row "V53: never in on a read of a PR not open"; model alone: in, not open: close                                                          |
| V54 | in before the admission is answered          | killed by row "re-queued when checks pass on another head, said once GitHub shows it"                                                               |
| V55 | writes ignore the wait                       | killed by row "a refused write is retried at its backoff, warned once, and nextWriteAt arms it"                                                     |
| V56 | writes to a PR not open                      | killed by row "NEW-9: a late ejection on a merged PR writes nothing, and the next read ends it"                                                     |
| V57 | writes always the trigger first              | killed by row "NEW-3: a replica lagging past settle with the state between the eject's writes keeps the m"                                          |
| V58 | writes a landed label again                  | killed by row "H2b: a verdict on a ref read started before the eject changes nothing"                                                               |
| V59 | nextWriteAt ignores the wait                 | killed by row "a rate limit waits until it lifts, and never shortens a backoff"                                                                     |
| V60 | nextWriteAt on a PR not open                 | killed by row "writes > writes go to an open PR only"                                                                                               |
| V61 | settlesAt the last label                     | killed by row "V61: settlesAt is when the first label answered can be read"                                                                         |
| V62 | settlesAt never                              | killed by row "records end > settlesAt says when a read ends what the record holds"                                                                 |
| V63 | prunable with a mark                         | killed by row "a retry mark outlives a close, and failed taken off while closed ends it"                                                            |
| V64 | prunable with a decision                     | killed by the model: stdout / test/membershipModel.test.ts > membership model > queued by a person, CI failing: every property on e                 |
| V65 | backoff never doubles                        | killed: the suite hangs (`attemptsCap` never reaches the ceiling)                                                                                   |
| P01 | in the lane, any head kept                   | killed by row "a fork's author pushing off its pin is dropped at once"                                                                              |
| P02 | webhooks off, no first-sight pin             | killed by row "Addition 4: webhooks off, a fork is pinned at the head it is first judged at"                                                        |
| P03 | webhooks on, a first-sight pin               | killed by row "NEW-4: the labeled webhook pins its head with no record, before or after the poll"                                                   |
| P04 | a join accepts no head                       | killed by row "Addition 4: webhooks off, a fork is pinned at the head it is first judged at"                                                        |
| P05 | the wait starts again each time              | killed by row "forks > no pin past pinWait is dropped"                                                                                              |
| P06 | pinWait boundary                             | killed by row "forks > no pin past pinWait is dropped"                                                                                              |
| P07 | a published head not accepted                | killed by row "Addition 4: webhooks off, a fork is pinned at the head it is first judged at"                                                        |
| P08 | the labeled webhook ignored                  | killed by row "NEW-4: the labeled webhook pins its head with no record, before or after the poll"                                                   |
| P09 | never let go for want of a pin               | killed by row "forks > no pin past pinWait is dropped"                                                                                              |
