// The inputs both sides render: `node inputs.ts > prompts.inputs.jsonl`. The Rust renders them in
// `crates/resolver/src/fixtures.rs` into `prompts.rust.jsonl`; `prompts.test.ts` holds the
// TypeScript to that, entry by entry, byte for byte. Each entry's `id` says which branch of which
// function it reaches; `prompts.test.ts` lists the branches and fails if one has no entry.
//
// Values carry what JavaScript and Rust disagree on: U+0085 (whitespace to Rust, not to
// JavaScript's `trim`), U+FEFF (the reverse), CRLF line ends, non-ASCII text, and characters a
// template treats specially (`{}`, `$`, backticks, backslashes).

type Verify =
  | "none"
  | { readonly configured: ReadonlyArray<string> }
  | { readonly ci: ReadonlyArray<string> };

const configured: Verify = { configured: ["pnpm test", "cargo test --workspace"] };
const ci: Verify = { ci: ["npm run lint", "go test ./..."] };
// biome-ignore lint/suspicious/noTemplateCurlyInString: a literal `${x}`, which a template would expand.
const odd = "Wörk `${x}` {braces} \\ back\\slash and 「漢字」";

const entries: Array<Record<string, unknown>> = [];
const add = (id: string, fn: string, args: Record<string, unknown>) =>
  entries.push({ id, fn, ...args });

// `verify_section` and `checks_section`, every kind, and an empty command list.
for (const [name, verify] of [
  ["none", "none"],
  ["configured", configured],
  ["ci", ci],
  ["configured-empty", { configured: [] }],
  ["ci-one", { ci: [odd] }],
] as const) {
  add(`verifySection/${name}/resolve`, "verifySection", { verify, after: "resolve" });
  add(`verifySection/${name}/fix`, "verifySection", { verify, after: "fix" });
  add(`checksSection/${name}`, "checksSection", { verify });
}

// `prompt` (resolve): where it stopped, how many files, each kind of verify.
const replay = { replay: "feat: add the retry\n\nIt retries 3 times.\r\n" };
add("resolve/replay/two-files/configured", "resolve", {
  conflicted: ["src/a.ts", "src/b ü.ts"],
  title: "feat(queue): keep the lane moving",
  body: "Fixes #12.\n\n- one\n- two",
  stopped: replay,
  trunk: "main",
  verify: configured,
});
add("resolve/merge/one-file/ci", "resolve", {
  conflicted: ["pnpm-lock.yaml"],
  title: odd,
  body: "",
  stopped: "merge",
  trunk: "release/2.x",
  verify: ci,
});
add("resolve/replay/no-files/none", "resolve", {
  conflicted: [],
  title: "",
  body: "\u0085 body with odd whitespace \ufeff",
  stopped: { replay: "" },
  trunk: "trunk",
  verify: "none",
});

// `fix_prompt`: no failure, one, several; details trimmed as Rust trims them.
add("fix/two-failures/configured", "fix", {
  failures: [
    { name: "test", details: "\n\n  FAIL src/a.test.ts\n  expected 1, got 2\n\n" },
    { name: "lint ✓", details: "\u0085\u2028error: unused import\u0085" },
  ],
  title: "fix: it",
  body: "Body.",
  trunk: "main",
  verify: configured,
});
add("fix/one-failure/ci", "fix", {
  failures: [{ name: "pr-title", details: "\ufeffThe title must be conventional.\ufeff" }],
  title: odd,
  body: "",
  trunk: "main",
  verify: ci,
});
add("fix/no-failures/none", "fix", {
  failures: [],
  title: "t",
  body: "b",
  trunk: "dev",
  verify: "none",
});

// The markers: found, absent, empty, repeated, nested, mid-line, indented, CRLF, odd whitespace.
const markers: ReadonlyArray<[string, string]> = [
  ["absent", "Fixed it."],
  ["found", "It lacks a scope.\n  MARK fix(queue): keep the lane moving \n"],
  ["empty", "MARK   "],
  ["repeated", "MARK first\nMARK second"],
  ["nested", "MARK MARK inner"],
  ["mid-line", "So I wrote MARK not this"],
  ["crlf", "line one\r\nMARK with crlf\r\nlast"],
  ["nel-around", "\u0085MARK value\u0085"],
  ["bom-around", "\ufeffMARK value\ufeff"],
  ["no-space", "MARKvalue"],
  ["unicode", `MARK ${odd}`],
  ["only-marker-line-last", "a\nb\nMARK z"],
];
for (const [fn, mark] of [
  ["gaveUp", "MERGEPATROL_GIVE_UP:"],
  ["newTitle", "MERGEPATROL_RETITLE:"],
  ["commitSubject", "MERGELOOP_COMMIT:"],
] as const) {
  for (const [name, text] of markers) {
    add(`${fn}/${name}`, fn, { text: text.replaceAll("MARK", mark) });
  }
}

// The review prompt's sections, each branch, and the prompt itself at each depth and scope.
const finding = (title: string, more: Record<string, unknown> = {}) => ({
  title,
  confidence: 80,
  lean: "change",
  finding: "f",
  suggestion: `Fix ${title}.`,
  ...more,
});
const here = { file: "src/a.ts", line: 12, also_at: [{ file: "src/b ü.ts", line: null }] };
const answered = [
  { finding: finding("Off by one", here), answer: { call: "fine" }, by: "ana" },
  { finding: finding(odd), answer: { call: "change", note: "use `<=`" }, by: "bo-b" },
];
const failed = { command: "pnpm vitest run a.test.ts", failed: true };
const sentBack = [
  { finding: finding("Resolved, no reply", here), reply: "  ", resolved: true },
  { finding: finding("Resolved, replied"), reply: "\u0085Done in 3f2a.\u0085", resolved: true },
  { finding: finding("Open, no reply", { evidence: failed }), reply: "", resolved: false },
  {
    finding: finding("Open, replied", { evidence: { ...failed, failed: false } }),
    reply: "\ufeffIt is meant.",
  },
];
add("answeredSection/none", "answeredSection", { answered: [] });
add("answeredSection/fine-and-change", "answeredSection", { answered });
add("sentBackSection/none", "sentBackSection", { sentBack: [] });
add("sentBackSection/every-reply", "sentBackSection", { sentBack });
const scopes: ReadonlyArray<[string, unknown]> = [
  ["whole", "whole"],
  ["since", { since: "3f2a9c1" }],
  ["approved", { approved: "b7e0d44" }],
  ["queue-commits", { queue: ["1111111 fix: lint", "2222222 chore: resolve"] }],
  ["queue-empty", { queue: [] }],
];
for (const [name, scope] of scopes) add(`scopeSection/${name}`, "scopeSection", { scope });
for (const [name, approved, queue, reviewed] of [
  ["all", "b7e0d44", ["1111111 fix: lint"], "3f2a9c1"],
  ["queue-and-reviewed", null, ["1111111 fix: lint"], "3f2a9c1"],
  ["queue", null, ["1111111 fix: lint"], null],
  ["reviewed", null, [], "3f2a9c1"],
  ["nothing", null, [], null],
] as const) {
  add(`scopeOf/${name}`, "scopeOf", { approved, queue, reviewed });
}
add("belowSection/none", "belowSection", { below: null });
add("belowSection/some", "belowSection", { below: "feat/layer-1" });
for (const depth of ["quick", "standard", "deep"]) {
  for (const fn of ["reportSection", "evidenceSection", "rerunSection", "panelSection"]) {
    add(`${fn}/${depth}`, fn, { depth });
  }
}
const review = (more: Record<string, unknown>) => ({
  base: "a1b2c3d",
  title: "feat(queue): keep the lane moving",
  body: "Fixes #12.\n\n- one",
  trunk: "main",
  below: null,
  answered: [],
  sentBack: [],
  verify: configured,
  scope: "whole",
  depth: "standard",
  ...more,
});
add("review/whole/standard/configured", "review", review({}));
add(
  "review/since/deep/ci/below/answered/sent-back",
  "review",
  review({
    title: odd,
    body: "",
    below: "feat/layer-1",
    answered,
    sentBack,
    verify: ci,
    scope: { since: "3f2a9c1" },
    depth: "deep",
  }),
);
add(
  "review/approved/quick/none",
  "review",
  review({ scope: { approved: "b7e0d44" }, depth: "quick", verify: "none" }),
);
add("review/queue/standard", "review", review({ scope: { queue: ["1111111 fix: lint"] } }));

// The question and verify prompts, what a verifier is told a finding claims, and how an answer's
// last line reads as a verdict.
const asked = finding("Retries forever", {
  ...here,
  unsure: "Whether it is meant.",
  finding: "\u0085It loops.\ufeff",
});
const question = {
  base: "a1b2c3d",
  title: odd,
  finding: asked,
  question: "It is by design: see ADR 4.",
};
add("question/sent-back", "question", { ...question, sentBack: true });
add("question/human", "question", { ...question, sentBack: false });
add("question/whole-pr", "question", {
  ...question,
  finding: finding("All of it"),
  sentBack: true,
});
add("verify", "verify", { base: "a1b2c3d", title: odd, claim: "kind: security\ntitle: t" });
add("claim/places", "claim", {
  finding: { ...asked, kind: "public_api", title: " \u0085Spaced\t" },
});
add("claim/whole-pr", "claim", { finding: finding("\ufeffAll of it\ufeff") });
const answers: ReadonlyArray<[string, string]> = [
  ["empty", ""],
  ["blank-lines", "\n \n\t\n"],
  ["last", "The caller holds the lock.\n\nVERDICT: withdrawn\n"],
  ["dressed", "Fine.\n`verdict: withdrawn`"],
  ["starred", "Reached.\n**VERDICT: holds.**"],
  ["intended", "It retries by design.\nVERDICT: intended"],
  ["stands", "It still races.\nVERDICT: stands"],
  ["not-last", "VERDICT: withdrawn\nBut on second look it races."],
  ["does-not-hold", "A middleware rejects it first.\n`verdict: does not hold`"],
  ["holds", "The header reaches it unchecked.\n\nVERDICT: holds\n"],
  ["holds-alone", "VERDICT: holds"],
  ["dressing-only-last", "Reached.\nVERDICT: holds\n**\n` . `"],
  ["crlf", "Reached.\r\nVERDICT: HOLDS\r\n"],
  ["nel-around", "Reached.\n\u0085VERDICT: holds\u0085"],
  ["bom-around", "Reached.\n\ufeffVERDICT: holds\ufeff"],
  ["tab-inside-dressing", "Reached.\n` VERDICT: holds\t`"],
  ["non-ascii-case", "Reached.\nVERDİCT: holds"],
  ["upper-folds-differ", "Reached.\nverd\u0131ct: hold\u017f"],
];
for (const fn of ["lastLine", "withdraws", "vote"]) {
  for (const [name, text] of answers) {
    // The TypeScript's vote leaves the verdict out of its why here; `prompts.test.ts` tests it.
    if (fn === "vote" && name === "dressing-only-last") continue;
    add(`${fn}/${name}`, fn, { text });
  }
}

process.stdout.write(entries.map((e) => `${JSON.stringify(e)}\n`).join(""));
