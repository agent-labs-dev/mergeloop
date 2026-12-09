# Mutants no test can kill, and why

Each survives because no input reaches a behaviour that differs, not because a test is missing.
Each is argued by the scenario that would be needed to tell it apart, and why that scenario
cannot occur. Round 4's own pass left none: the two the review rejected last round
(`seen-sweep-whole`, `setup-empty-state-ok`) are killed now, by a count of what a put visits and
by the reply's words and the absence of a store read.

## `names-unicode-fold`: `toLowerCase()` for `Str.asciiLowercase` in `repoKey`

`src/names.ts`: `Option.some(Str.asciiLowercase(...))` becomes `.toLowerCase()`.

To differ, the two folds need an input where they disagree. They disagree only on a character
outside ASCII (`toLowerCase` folds U+212A, U+0130 and others; `asciiLowercase` folds `A`–`Z`
alone). `repoKey` folds only after `validOwner` and `NAME` have accepted every character, and both
are ASCII-only alphabets. No character outside ASCII reaches the fold, so the two give the same
key for every input that has one. This is the gate's whole purpose: the fold sees only what
GitHub's alphabet allows.

## `admin-no-kept`: `admins.put(key, true)` for `admins.put(key, admin)` in `repoAdmin`

`src/caller.ts`: the value kept after GitHub answers.

To differ, the put must run with `admin === false`. It runs only after
`if (!admin) return yield* refused(403, ...)`, which leaves on every `false`. So at the put
`admin` is always `true`, and both put `true`.

## `answer-browser-ignored`: `takeConsent(requestHash, Option.getOrElse(browser, () => ""), now)`

`src/consent.ts`, in `answer`: the browser's hash when the cookie is missing.

To differ, `browser` must be `None` at the call. The line before is
`if (Option.isNone(browser)) return unanswerable;`, so the call is reached only with
`Some(browser)`, where both expressions give `browser.value`.
