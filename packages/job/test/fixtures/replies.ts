// The agent answers both sides parse as a review: `node replies.ts > replies.inputs.jsonl`. The
// Rust's `parse_review` reads them in `crates/mergepatrol/src/job/fixtures.rs` into
// `replies.rust.jsonl`; `reply.test.ts` holds the TypeScript to that, byte for byte. Each `id`
// says which branch it reaches. All stay within the bounds the TypeScript adds, where it reads
// as the Rust does; `reply.test.ts` tests those bounds on their own.

type Outcome = "resolved" | Record<string, string>;
const entries: Array<{ id: string; outcome: Outcome; text: string }> = [];
const add = (id: string, text: string, outcome: Outcome = "resolved") =>
  entries.push({ id, outcome, text });

const finding = (title: string, more: Record<string, unknown> = {}) => ({
  kind: "security",
  title,
  file: "src/a.ts",
  line: 3,
  confidence: 70,
  lean: "fine",
  finding: "f",
  ...more,
});
const review = (findings: Array<unknown>, more: Record<string, unknown> = {}) =>
  JSON.stringify({ summary: "s", findings, ...more });
const one = review([finding("t")]);

// How the run ended.
for (const tag of ["unavailable", "timed_out", "over_turns", "failed", "gave_up"]) {
  add(`outcome/${tag}`, one, { [tag]: `${tag}: why ü` });
}

// Where the JSON is, and when there is none.
add("found/alone", one);
add("found/code-block", `Here it is:\n\`\`\`json\n${one}\n\`\`\`\nDone.`);
add("no-parse/brace-in-prose-before", `I read {a} and wrote:\n${one}`);
add("not-json/none", "I could not review it.");
add("not-json/close-before-open", "} then {");
add("not-json/open-only", "{");
add("not-json/empty", "");

// What does not parse, as serde_json reads it.
add("no-parse/bad", "{bad}");
add("no-parse/wrong-type", '{"summary": 1}');
add("no-parse/no-findings", '{"summary": "s"}');
add("no-parse/lone-surrogate", '{"summary": "\\ud800", "findings": []}');
add("no-parse/lone-surrogate-key", '{"summary": "s", "findings": [], "\\udc00": 1}');
add("parses/surrogate-pair", '{"summary": "\\ud83d\\ude00", "findings": []}');
for (const [name, line] of [
  ["fraction", "3.0"],
  ["exponent", "3e0"],
  ["upper-exponent", "3E0"],
  ["minus-zero", "-0"],
  ["negative", "-3"],
  ["too-big", "4294967296"],
  ["far-too-big", "18446744073709551616"],
]) {
  add(`no-parse/line-${name}`, one.replace('"line":3', `"line":${line}`));
}
add("parses/line-zero", one.replace('"line":3', '"line":0'));
add("parses/line-max", one.replace('"line":3', '"line":4294967295'));
add("parses/float-in-an-unknown-key", review([finding("t", { extra: 1.5 })]));
const nested = (n: number) => `${"[".repeat(n)}${"]".repeat(n)}`;
add("parses/depth-127", `{"summary": "s", "findings": [], "x": ${nested(126)}}`);
add("no-parse/depth-128", `{"summary": "s", "findings": [], "x": ${nested(127)}}`);
// Past `DEPTH_MAX` brackets, each in a string, after an escaped quote and an escaped backslash.
const brackets = "[".repeat(200);
add(
  "parses/brackets-in-strings",
  review([finding(brackets, { finding: `\\"${brackets}`, unsure: `\\${brackets}` })]),
);
add("parses/duplicate-key", '{"summary": "first", "summary": "second", "findings": []}');

// What it keeps of what parses.
add(
  "kept/no-title-dropped",
  review([finding("t"), finding(" "), finding("\u0085\t"), finding("\ufeff")]),
);
add("kept/confidence-capped", review([finding("t", { confidence: 150 })]));
add("no-parse/confidence-256", review([finding("t", { confidence: 256 })]));
add("kept/no-kind-is-other", review([finding("t", { kind: undefined })]));
add(
  "kept/stray-settled",
  review([finding("t", { settled: "maybe" }), finding("u", { settled: "fixed" })]),
);
add("kept/ids-renumbered", review([finding("t", { id: "x9" }), finding("u", { id: "x9" })]));
add(
  "kept/nul",
  review([finding("reads \u0000\u001f", { checked: ["a\u0000"] })], { summary: "\u0000" }),
);
add(
  "kept/whole-finding",
  review([
    finding("All of it", {
      file: null,
      line: null,
      lean: "change",
      unsure: "u",
      checked: ["c"],
      would_clear: "w",
      suggestion: "s",
      evidence: { command: "pnpm test", files: ["a.test.ts"] },
      needs_human: true,
      related: [{ file: "b.ts", line: 4, why: "y" }],
      also_at: [{ file: "c.ts", line: null }],
    }),
  ]),
);
const leans = ["fine", "pre_existing", "change"];
add(
  "kept/most-first-of-30",
  review(Array.from({ length: 30 }, (_, i) => finding(`n${i}`, { lean: leans[i % 3] }))),
);
add("kept/exactly-25", review(Array.from({ length: 25 }, (_, i) => finding(`n${i}`))));
add("kept/none", review([]));

process.stdout.write(entries.map((e) => `${JSON.stringify(e)}\n`).join(""));
