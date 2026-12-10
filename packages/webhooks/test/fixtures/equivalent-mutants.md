# Mutants judged equivalent

Each survivor of the author's mutation passes that no test kills, with the scenario that makes it
equivalent. The scripts and their full runs are not in the repository; each mutant below names
the code it changed, so it can be applied again by hand.

## Round 3

- **`take`'s parts newest first** (`redeliver.ts`, `for (const part of parts)` reversed). The
  store makes order irrelevant on its own: a row never moves backwards (`take`'s two
  `delivery_id` clauses) and the cursor takes the larger (`max(last, excluded.last)`). Each of
  those clauses has its own killing test in `packages/workspace/test/redeliveries.test.ts`;
  taking the parts oldest first is a second guard, not a behaviour.
- **The commit count left out of the fold's cleared slots** (`payload.ts`,
  `[COMMITS_LISTED, COMMIT_COUNT, ...TOUCH]` without `COMMIT_COUNT`). `begin` sets the count to 0
  whenever a list starts, and the count is read only when `COMMITS_LISTED` is true, which only
  `begin` sets: a stale count is never read.
- Removed rather than kept: the deadline on the read step (`receive.ts`). The step is WebCrypto
  and a synchronous scan; no timeout can cut a synchronous scan, and WebCrypto does not hang. Its
  time comes out of what is left for the dispatch.

## Round 2

- **Leading zero check** (`json.ts`, `if (isDigit(...)) return false` after a `0`). A digit after
  a leading zero is refused by what must follow a value (`,`, `]`, `}` or the end). Removed.
- **`u64` overflow at exactly 2^64** (`h >= TWO32` to `h > TWO32`). The significand 2^64 instead
  of its truncation with one more power of ten: the two `f64`s differ by less than a factor of
  ten, which can never cross `f64`'s overflow edge, and neither is kept as a `u64`.
- **The exponent's `i32` overflow threshold one higher**, and **no saturation**. Past `i32`, both
  paths reach the same answer: refused for a positive exponent of a non-zero significand, zero
  otherwise.
- **The commits fold's touches reset in `begin`**. The key's slots are cleared before its value.
  Removed.
- **The check suite's PR cap 100 to 99**: then the test read the constant. Round 3 states the
  number in the test, and kills it.
- **The sweep ignoring `reached`**: `Listing` then gave `next` as none exactly when `reached`.
  Removed with the catch-up in round 3.
- **The budget spent in the redelivery loop, `continue` for `break`**. Every later redelivery
  fails at the counter before it is sent, and nothing is written for it.

## Round 1

- **The budget spent in the redelivery loop, `continue` for `break`**: as in round 2.
