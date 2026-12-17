// The inputs both sides render: `node texts.ts > texts.inputs.jsonl`. The Rust renders them with
// its own functions in `crates/mergepatrol/src/review/fixtures.rs` into `texts.rust.jsonl`, which
// the TypeScript is held to, entry by entry, byte for byte. Each entry's `id` says which case of
// which text it is; `fn` names the Rust function that renders it.
//
// Every input is made up here. The findings are written as the Rust's serde writes a `Judged`.
// Values carry what JavaScript and Rust disagree on: U+0085 (whitespace to Rust's `trim`, not to
// JavaScript's), U+FEFF (the reverse), CRLF line ends, characters outside the Basic Multilingual
// Plane (one `char` to Rust, two code units to JavaScript) at the edge of a cut, terminal escapes
// in a command's output, and backtick runs that could close a code block.

type Json = Record<string, unknown>;

const entries: Array<Json> = [];
const add = (id: string, fn: string, args: Json) => entries.push({ id, fn, ...args });

const HEAD = "abc1234";
const LATER = "def5678";

const evidence = (over: Json = {}): Json => ({
  command: "pnpm vitest run test/retry.test.ts",
  files: ["test/retry.test.ts"],
  patch: '+it("stops after three tries", () => {\n+  expect(retry(fail)).toBe(3);\n+});',
  output: "FAIL test/retry.test.ts > stops after three tries\nexpected 4 to be 3",
  failed: true,
  ...over,
});

/** A finding as the Rust's serde writes a `Judged`: sent back to the author, by default. */
const judged = (over: Json = {}, flags: Json = {}): Json => ({
  id: "f1",
  kind: "other",
  title: "Retry loop has no cap",
  file: "src/retry.ts",
  line: 42,
  confidence: 90,
  lean: "change",
  finding: "The loop retries forever when the call keeps failing.",
  unsure: "",
  checked: [],
  would_clear: "",
  suggestion: "Stop after three tries and return the last error.",
  evidence: evidence(),
  needs_human: false,
  code: [],
  related: [],
  also_at: [],
  ...over,
  asked: false,
  sent_back: true,
  withdrawn: false,
  threaded: false,
  bar: 80,
  ...flags,
});
const asked = { asked: true, sent_back: false };
const cleared = { asked: false, sent_back: false };

const votes = (...verdicts: ReadonlyArray<string>) => ({
  needed: 2,
  votes: verdicts.map((verdict, i) => ({ verdict, why: `  reason ${i + 1}, read in the code\n` })),
});

const long = (n: number, unit = "x") => unit.repeat(n);
// Characters outside the Basic Multilingual Plane: one `char` each to Rust.
const astral = (n: number) => "🦀".repeat(n);
const ansi =
  "\u001b[32m- Expected\u001b[39m\n\u001b[31m+ Received\u001b[39m\n\n\u001b[2K\u001b[1G" +
  "\u001b]8;;https://example.test/run\u0007link text\u001b]8;;\u0007\tafter a tab\r\nend\n";
const backticks = "a ``` fence in the output\n```` and a longer one\n`single`";

// The finding's thread: `thread_body`, and the reply when a later review finds it again:
// `still_holds`. Each case renders both.
const threads: Array<[string, Json]> = [
  ["sent-back-evidence", judged()],
  ["sent-back-no-suggestion", judged({ suggestion: "" })],
  ["sent-back-suggestion-crlf", judged({ suggestion: "Cap it.\r\nThen log the last error." })],
  ["for-a-human", judged({ needs_human: true, evidence: undefined }, asked)],
  ["for-a-human-security", judged({ kind: "security", evidence: undefined }, asked)],
  ["whole-pr", judged({ file: undefined, line: undefined })],
  ["file-no-line", judged({ line: undefined })],
  [
    "also-at",
    judged({
      also_at: [
        { file: "src/b.ts", line: 9, code: [] },
        { file: "src/c.ts", code: [] },
      ],
    }),
  ],
  [
    "also-at-whole-pr",
    judged({
      file: undefined,
      line: undefined,
      also_at: [{ file: "src/b.ts", line: 3, code: [] }],
    }),
  ],
  ["evidence-not-failed", judged({ evidence: evidence({ failed: false }) })],
  ["evidence-no-patch", judged({ evidence: evidence({ patch: "", files: [] }) })],
  ["evidence-many-files", judged({ evidence: evidence({ files: ["a.ts", "b.ts", "c.ts"] }) })],
  ["evidence-ansi", judged({ evidence: evidence({ output: ansi }) })],
  [
    "evidence-backticks",
    judged({ evidence: evidence({ output: backticks, patch: `+${backticks}` }) }),
  ],
  [
    "evidence-trailing-space",
    judged({ evidence: evidence({ output: "line\n\n  \n\u0085", patch: "+x\n\n" }) }),
  ],
  [
    "panel-upheld",
    judged({
      kind: "security",
      evidence: undefined,
      verified: votes("holds", "holds", "does_not_hold"),
    }),
  ],
  [
    "panel-split",
    judged({
      kind: "security",
      evidence: undefined,
      verified: votes("holds", "abstained", "does_not_hold"),
    }),
  ],
  ["panel-and-evidence", judged({ verified: votes("holds", "holds") })],
  [
    "panel-why-empty",
    judged({
      evidence: undefined,
      verified: { needed: 2, votes: [{ verdict: "holds", why: "" }] },
    }),
  ],
  ["patch-too-long", judged({ evidence: evidence({ patch: `+${long(60_000)}` }) })],
  ["patch-just-fits", judged({ evidence: evidence({ patch: `+${long(58_000)}` }) })],
  [
    "everything-long",
    judged({
      title: long(400, "t"),
      finding: long(5_000, "f"),
      suggestion: long(5_000, "s"),
      evidence: evidence({
        command: long(1_200, "c"),
        files: Array.from({ length: 300 }, (_, i) => `test/file${i}.ts`),
        output: long(5_000, "o"),
        patch: "+small",
      }),
      also_at: Array.from({ length: 400 }, (_, i) => ({ file: `src/f${i}.ts`, line: i, code: [] })),
    }),
  ],
  [
    "astral-at-the-cut",
    judged({ title: astral(320), finding: astral(4_100), suggestion: astral(4_001) }),
  ],
  ["title-marker", judged({ title: "Retry loop has no cap --> ever --- and ---> more" })],
  ["title-spaces-case", judged({ title: "  Retry LOOP has no cap \u0085" })],
  ["title-bom", judged({ title: "﻿Retry loop" })],
  ["empty-finding", judged({ finding: "", suggestion: "" })],
  [
    "markdown-in-text",
    judged({ finding: "`code` **bold** <details> | table |", title: "A `ticked` title" }),
  ],
];
for (const [id, finding] of threads) {
  add(`thread/${id}`, "thread_body", { finding, head: HEAD });
  add(`still/${id}`, "still_holds", { finding, head: LATER });
}

// The review's summary on GitHub: `review_body`, in each state a review ends in.
const done = (over: Json = {}): Json => ({
  error: null,
  refused: false,
  ran_out: null,
  summary: "It reads the retry path and the client's errors.",
  findings: [],
  asked: [],
  ...over,
});
const fine = (id: string, title: string, confidence = 95) =>
  judged({ id, title, lean: "fine", evidence: undefined, confidence }, cleared);
const under = judged({ id: "f3", title: "Log level is loud", confidence: 60 }, cleared);
const unshown = judged({ id: "f4", title: "Maybe a race", evidence: undefined }, cleared);
const unshownVoted = judged(
  {
    id: "f5",
    title: "Token compared loosely",
    kind: "security",
    evidence: undefined,
    verified: votes("holds", "does_not_hold", "abstained"),
  },
  cleared,
);
const preExisting = (id: string, over: Json = {}) =>
  judged(
    {
      id,
      title: "Old off-by-one in paging",
      lean: "pre_existing",
      evidence: undefined,
      file: "src/page.ts",
      line: 7,
      ...over,
    },
    cleared,
  );
const budget = (over: Json = {}): Json => ({
  provider: "anthropic",
  model: "claude-opus",
  effort: "high",
  depth: "standard",
  timeout_secs: 900,
  max_turns: 140,
  ...over,
});
const time = { limit: "time", budget: budget() };
const turns = { limit: "turns", budget: budget({ depth: "deep" }) };
const bodies: Array<[string, Json]> = [
  ["all-clear-nothing", done()],
  ["all-clear-no-summary", done({ summary: "" })],
  [
    "all-clear",
    done({
      findings: [
        fine("f1", "Retry is capped"),
        fine("f2", "Errors are kept"),
        under,
        unshown,
        unshownVoted,
      ],
    }),
  ],
  [
    "sent-back",
    done({ findings: [judged(), judged({ id: "f2", title: "Second" }), fine("f3", "Fine one")] }),
  ],
  ["asks-owners", done({ findings: [judged({}, asked)], asked: ["alice", "acme/platform"] })],
  [
    "asks-anyone",
    done({ findings: [judged({}, asked), judged({ id: "f2", title: "Two" }, asked)] }),
  ],
  [
    "mixed",
    done({
      findings: [
        judged(),
        judged({ id: "f2", title: "Ask" }, asked),
        under,
        preExisting("f4"),
        fine("f5", "Fine"),
      ],
      asked: ["bob"],
    }),
  ],
  [
    "pre-existing",
    done({
      findings: [
        preExisting("f1"),
        preExisting("f2", { file: undefined, line: undefined, title: "Whole repo" }),
      ],
    }),
  ],
  [
    "pre-existing-also-at",
    done({ findings: [preExisting("f1", { also_at: [{ file: "src/q.ts", line: 3, code: [] }] })] }),
  ],
  [
    "pre-existing-long",
    done({
      findings: [
        preExisting("f1", { finding: long(3_000, "w"), title: `Ünïcode & ?#= ${long(120, "t")}` }),
      ],
    }),
  ],
  [
    "security-panel",
    done({
      findings: [
        judged({
          kind: "security",
          evidence: undefined,
          verified: votes("holds", "holds", "abstained"),
        }),
        unshownVoted,
      ],
    }),
  ],
  ["refused-fork", done({ error: "The agent does not review PRs from forks.", refused: true })],
  [
    "refused-too-large",
    done({
      error:
        "The PR changes 151 files, more than the agent reviews (150): split it into smaller PRs, or have a person review it.",
      refused: true,
    }),
  ],
  [
    "ran-out-time",
    done({
      error:
        "the review ran out of its 15 minutes, by claude-opus at high effort and standard depth: timed out",
      ran_out: time,
    }),
  ],
  [
    "ran-out-turns-carried",
    done({
      error:
        "the review went over its 140 turns, by claude-opus at high effort and deep depth, on 0123456789ab; this head runs on the same budget",
      ran_out: turns,
    }),
  ],
  ["failed", done({ error: "the job wrote no review" })],
  ["failed-long", done({ error: long(5_000, "e") })],
  ["summary-long", done({ summary: astral(4_100), findings: [judged()] })],
  ["summary-crlf", done({ summary: "Line one.\r\nLine two.\u0085" })],
  ["cleared-titles-long", done({ findings: [fine("f1", long(400, "c"))] })],
];
for (const [id, d] of bodies) {
  add(`body/${id}`, "review_body", { mention: "@mergeloop", repo: "acme/app", number: 7, done: d });
}

// The agent's answer in a thread: `answer_body`.
for (const [id, answer, withdrew] of [
  ["answer", { ok: "  It holds: the loop has no cap.\n" }, false],
  ["answer-withdrawn", { ok: "You're right, the caller caps it." }, true],
  ["answer-error", { err: "the job ran out of time" }, false],
  ["answer-error-withdrawn", { err: "x" }, true],
  ["answer-long", { ok: astral(4_100) }, false],
  ["answer-trim", { ok: "\u0085﻿ answer ﻿\u0085" }, false],
  ["answer-empty", { ok: "" }, false],
] as const) {
  add(`answer/${id}`, "answer_body", { answer, withdrew });
}

// How the review ended, as the PR's activity says it: `ended`.
for (const [id, d, status] of [
  ["approved", done({ findings: [fine("f1", "a"), under] }), "approved"],
  ["approved-empty", done(), "approved"],
  ["changes", done({ findings: [judged(), judged({ id: "f2" }), fine("f3", "c")] }), "changes"],
  ["asks", done({ findings: [judged({}, asked), judged({ id: "f2" })] }), "asks"],
  ["failed", done({ error: "the job wrote no review" }), "failed"],
] as const) {
  add(`ended/${id}`, "ended", { done: d, status });
}

// What a run that reached a limit says: `RanOut`'s display, alone, after the job's reason, and
// carried to the next head (`carried`).
for (const [id, ranOut] of [
  ["time-15", time],
  ["time-rounded-up", { limit: "time", budget: budget({ timeout_secs: 901 }) }],
  ["time-under-a-minute", { limit: "time", budget: budget({ timeout_secs: 30 }) }],
  ["turns-deep", turns],
  [
    "turns-quick-openrouter",
    { limit: "turns", budget: budget({ provider: "openrouter", depth: "quick", effort: "low" }) },
  ],
] as const) {
  add(`ran-out/${id}`, "ran_out", { ran_out: ranOut });
}
add("reached/time", "reached", {
  ran_out: time,
  why: "the agent did not finish within 15 minutes",
});
for (const [id, earlier, b] of [
  ["same-budget", [{ head_sha: "0123456789abcdef", ran_out: turns }], turns.budget],
  ["short-head", [{ head_sha: "abc", ran_out: time }], time.budget],
  ["other-budget", [{ head_sha: "0123456789abcdef", ran_out: time }], budget({ max_turns: 141 })],
  [
    "newest-ran",
    [
      { head_sha: "1111111111111111", ran_out: null },
      { head_sha: "0123456789abcdef", ran_out: time },
    ],
    time.budget,
  ],
  ["none-earlier", [], time.budget],
] as const) {
  add(`carried/${id}`, "carried", { earlier, budget: b });
}

// Why the agent does not review a PR: `refused`.
for (const [id, fork, changed] of [
  ["fork", true, 1],
  ["fork-and-large", true, 900],
  ["at-the-limit", false, 150],
  ["over-the-limit", false, 151],
  ["none", false, 0],
] as const) {
  add(`refused/${id}`, "refused", { fork, changed });
}

for (const e of entries) process.stdout.write(`${JSON.stringify(e)}\n`);
