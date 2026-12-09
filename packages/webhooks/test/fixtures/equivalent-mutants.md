# Mutants judged equivalent

Each survivor of the author's mutation passes that no test kills, with the scenario that makes it
equivalent. The scripts and their full runs are not in the repository; each mutant below names
the code it changed, so it can be applied again by hand.

## Round 4

- **`bounded` forks with no time left** (`receive.ts`, `ms <= 0` to `ms < 0`, or the check
  dropped). With 0 or fewer milliseconds the join times out at once and the dispatch is stopped
  with `interruptUnsafe` before its first step: in Effect 4.2.1's scheduler the forked fiber has
  not run when the race ends, so the door is never reached (`withNoTimeLeftTheDoorIsNotKnocked`
  passes either way). The check stays: it is what makes "starts nothing" true by construction
  rather than by the scheduler's order.
- **The work forked without `restore`** (`Effect.forkDetach(restore(work))` to
  `Effect.forkDetach(work)`). In Effect 4.2.1 a fiber forked inside `uninterruptibleMask` starts
  interruptible all the same (checked: a fiber forked in a masked region and asked to stop with
  `interruptUnsafe` runs its `onInterrupt`). `restore` stays, so the work's interruptibility does
  not hang on that.

## Round 3

- **The commit count left out of the fold's cleared slots**. Moot: the commits fold is deleted in
  round 4.
- Removed rather than kept: the deadline on the read step (`receive.ts`). The step is WebCrypto
  and a synchronous scan; no timeout can cut a synchronous scan, and WebCrypto does not hang. Its
  time comes out of what is left for the dispatch.
- Withdrawn: "`take`'s parts newest first" was listed here as equivalent. It was not: with a
  success in one part and a later failure in another, the order changed the row, and the order
  decided whether a failed second `take` left the cursor past deliveries never recorded. Round 4
  records every part, then decides once (`record`, then `settle`), and the cursor moves only in
  `settle`.

## Round 2

- **Leading zero check** (`json.ts`). A digit after a leading zero is refused by what must follow
  a value (`,`, `]`, `}` or the end). Removed.
- **`u64` overflow at exactly 2^64** (`h >= TWO32` to `h > TWO32`). The significand 2^64 instead
  of its truncation with one more power of ten: the two `f64`s differ by less than a factor of
  ten, which can never cross `f64`'s overflow edge, and neither is kept as a `u64`.
- **The exponent's `i32` overflow threshold one higher**, and **no saturation**. Past `i32`, both
  paths reach the same answer: refused for a positive exponent of a non-zero significand, zero
  otherwise.
- **The commits fold's touches reset in `begin`**. Moot: the fold is deleted in round 4.
- **The check suite's PR cap 100 to 99**: killed in round 3, the test states the number.
- **The sweep ignoring `reached`**: moot, the catch-up is deleted in round 3.
- Withdrawn: "the budget spent in the redelivery loop, `continue` for `break`" was listed as
  equivalent in rounds 1 and 2. It is not: `continue` logs a "redelivering" line and signs a JWT
  for every redelivery left, up to 39. `aRunStopsAtItsBudgetAmongItsRedeliveries` now counts the
  lines and kills it.
