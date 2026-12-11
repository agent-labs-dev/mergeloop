// The review an agent replies with, held to the Rust itself: `fixtures/replies.rust.jsonl` is what
// the Rust's `parse_review` reads of `fixtures/replies.inputs.jsonl`
// (`crates/mergepatrol/src/job/fixtures.rs`, which fails while that copy is stale).
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "@effect/vitest";
import { ReviewOutput } from "@mergeloop/protocol";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Json from "../src/json.ts";
import * as Reply from "../src/reply.ts";

const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
const jsonl = <T>(name: string): Array<T> =>
  fixture(name)
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l) as T);

type Input = { id: string; outcome: "resolved" | Record<string, string>; text: string };
const inputs = jsonl<Input>("replies.inputs.jsonl");
const rust = new Map(
  jsonl<{ id: string; out: unknown }>("replies.rust.jsonl").map((o) => [o.id, o.out]),
);

const TAGS = {
  gave_up: "GaveUp",
  failed: "Failed",
  over_turns: "OverTurns",
  timed_out: "TimedOut",
  unavailable: "Unavailable",
} as const;

const outcome = (o: Input["outcome"]): Reply.Outcome => {
  if (o === "resolved") return { _tag: "Resolved" };
  const [tag, why] = Object.entries(o)[0] as [keyof typeof TAGS, string];
  return { _tag: TAGS[tag], why };
};

const encode = Schema.encodeSync(ReviewOutput);

/** What the TypeScript reads of one answer, as the Rust's fixture holds it. */
const read = (outcome: Reply.Outcome, text: string): unknown =>
  Result.match(Reply.parseReview(outcome, text), {
    onSuccess: (review) => ({ ok: JSON.stringify(encode(review)) }),
    onFailure: (e) => ({ err: Reply.describe(e) }),
  });

const ok = (text: string) => {
  const r = Reply.parseReview({ _tag: "Resolved" }, text);
  if (Result.isFailure(r)) throw new Error(Reply.describe(r.failure));
  return r.success;
};

const finding = (title: string, more: Record<string, unknown> = {}) => ({
  title,
  confidence: 70,
  lean: "fine",
  finding: "f",
  ...more,
});
const review = (findings: Array<unknown>, more: Record<string, unknown> = {}) =>
  JSON.stringify({ summary: "s", findings, ...more });

describe("parseReview, against the Rust", () => {
  it("every answer reads as the Rust reads it, byte for byte", () => {
    expect(inputs.length).toBeGreaterThan(0);
    for (const e of inputs) {
      expect(rust.has(e.id), `${e.id}: not in replies.rust.jsonl; run regenerate.sh`).toBe(true);
      expect(read(outcome(e.outcome), e.text), e.id).toStrictEqual(rust.get(e.id));
    }
    expect(rust.size).toBe(inputs.length);
  });

  it("the TypeScript's reading of the whole set digests as the Rust's copy does", () => {
    const sha = (s: string) => createHash("sha256").update(s).digest("hex");
    const ours = inputs
      .map((e) => `${JSON.stringify({ id: e.id, out: read(outcome(e.outcome), e.text) })}\n`)
      .join("");
    expect(sha(ours)).toBe(sha(fixture("replies.rust.jsonl")));
  });

  // The branches of `parse_review` and `reply_json`, each with an entry that reaches it.
  it("every branch has an entry", () => {
    const branches: Record<string, ReadonlyArray<string>> = {
      "outcome: unavailable, timed out, over turns, failed, gave up": Object.keys(TAGS).map(
        (t) => `outcome/${t}`,
      ),
      "the JSON: alone, in a code block; none, `}` before `{`, `{` alone, empty": [
        "found/alone",
        "found/code-block",
        "not-json/none",
        "not-json/close-before-open",
        "not-json/open-only",
        "not-json/empty",
      ],
      "does not parse: syntax, a type, a missing field, a lone surrogate in a value or key": [
        "no-parse/bad",
        "no-parse/wrong-type",
        "no-parse/no-findings",
        "no-parse/lone-surrogate",
        "no-parse/lone-surrogate-key",
      ],
      "numbers: a float by its fraction, exponent or -0; out of range; at the bounds": [
        "no-parse/line-fraction",
        "no-parse/line-exponent",
        "no-parse/line-upper-exponent",
        "no-parse/line-minus-zero",
        "no-parse/line-negative",
        "no-parse/line-too-big",
        "no-parse/line-far-too-big",
        "parses/line-zero",
        "parses/line-max",
        "parses/float-in-an-unknown-key",
        "no-parse/confidence-256",
      ],
      "what JSON.parse normalises: duplicates' dropped values, numbers out of range": [
        "no-parse/lone-surrogate-behind-a-duplicate",
        "no-parse/lone-surrogate-in-an-unknown-duplicate",
        "no-parse/lone-low-surrogate-nested-duplicate",
        "no-parse/lone-surrogate-proto-duplicate",
        "no-parse/high-surrogate-then-not-low",
        "no-parse/high-surrogate-then-a-character",
        "no-parse/high-surrogate-then-an-escape",
        "no-parse/number-overflow-unknown-key",
        "no-parse/negative-overflow-unknown-key",
        "no-parse/overflow-behind-a-duplicate",
        "no-parse/long-integer-overflow",
        "parses/long-integer-in-range",
        "parses/underflow-unknown-key",
      ],
      "nesting: 127 deep parses, 128 does not; brackets in strings do not count": [
        "parses/depth-127",
        "no-parse/depth-128",
        "parses/brackets-in-strings",
      ],
      "kept: titles trimmed as Rust trims, confidence capped, kind defaulted, settled read": [
        "kept/no-title-dropped",
        "kept/confidence-capped",
        "kept/no-kind-is-other",
        "kept/stray-settled",
        "kept/ids-renumbered",
        "kept/nul",
        "kept/whole-finding",
        "parses/duplicate-key",
        "parses/duplicate-key-keeps-the-last",
        "parses/surrogate-pair",
      ],
      "FINDINGS_MAX: over, at, none": ["kept/most-first-of-30", "kept/exactly-25", "kept/none"],
    };
    const ids = new Set(inputs.map((e) => e.id));
    for (const [branch, want] of Object.entries(branches)) {
      for (const id of want) expect(ids.has(id), `${branch}: ${id}`).toBe(true);
    }
  });
});

describe("parseReview", () => {
  // `a_review_reads_from_the_agents_json_in_or_out_of_a_code_block`
  it("aReviewReadsFromTheAgentsJsonInOrOutOfACodeBlock", () => {
    const text =
      'Here it is:\n```json\n{"summary": "s", "findings": [{"kind": "security", "title": "t", "file": "a.rs", "line": 3, "confidence": 70, "lean": "fine", "finding": "f"}, {"kind": "other", "title": " ", "confidence": 90, "lean": "fine", "finding": ""}]}\n```';
    const r = ok(text);
    expect(r.summary).toBe("s");
    expect(r.findings.map((f) => f.id)).toEqual(["f1"]);
    const sure = ok(text.replace('"confidence": 70', '"confidence": 150')).findings[0];
    expect([sure?.confidence, sure?.kind, sure?.line]).toEqual([100, "security", Option.some(3)]);
    expect(ok(text.replace('"kind": "security", ', "")).findings[0]?.kind).toBe("other");
    const err = (o: Reply.Outcome, t: string) =>
      Result.match(Reply.parseReview(o, t), { onSuccess: () => null, onFailure: (e) => e });
    expect(err({ _tag: "Resolved" }, "I could not review it.")).toEqual({
      _tag: "Failed",
      message: "the agent's review is not JSON",
    });
    expect(err({ _tag: "Resolved" }, '{"summary": 1}')).toEqual({
      _tag: "Failed",
      message: "the agent's review does not parse",
    });
    expect(err({ _tag: "GaveUp", why: "no access" }, text)).toEqual({
      _tag: "Failed",
      message: "the agent gave up: no access",
    });
    for (const tag of ["Unavailable", "TimedOut", "OverTurns"] as const) {
      expect(err({ _tag: tag, why: "w" }, text)).toEqual({ _tag: tag, why: "w" });
    }
  });

  it("replyJson alone: a run that did not end is the agent failing, whatever stopped it", () => {
    const Any = Schema.Struct({});
    for (const tag of ["Failed", "OverTurns", "TimedOut", "Unavailable"] as const) {
      expect(Reply.replyJson(Any, { _tag: tag, why: "w" }, "{}")).toEqual(
        Result.fail("the agent failed: w"),
      );
    }
    expect(Reply.replyJson(Any, { _tag: "GaveUp", why: "w" }, "{}")).toEqual(
      Result.fail("the agent gave up: w"),
    );
  });

  // `a_nul_an_agent_writes_in_its_json_is_kept_as_u_fffd`, of `reply_json`.
  it("aNulAnAgentWritesInItsJsonIsKeptAsUFffd", () => {
    const Reply_ = Schema.Struct({
      findings: Schema.Array(Schema.Struct({ finding: Schema.String })),
    });
    const found = Reply.replyJson(
      Reply_,
      { _tag: "Resolved" },
      '{"findings": [{"file": "a.gz", "line": 1, "finding": "reads \\u0000\\u001f"}]}',
    );
    expect(Result.getOrThrow(found).findings[0]?.finding).toBe("reads \uFFFD\u001f");
  });
});

describe("what reads an agent's reply", () => {
  // Following the data, not the source's text: every one of these is a reply the platform's
  // parser takes (and so `JSON.parse` under any spelling, `Schema.fromJsonString`, a Response's
  // `json()`), and serde_json does not. Each is refused only if the reply reaches nothing but the
  // one reader.
  const review = (finding: string, summary = '"s"') =>
    `{"summary": ${summary}, "findings": [{"kind": "security", "title": "t", "confidence": 70, "lean": "fine", "finding": ${finding}}]}`;
  it("refuses every reply that only the platform's parser takes", () => {
    expect(Result.isSuccess(Reply.parseReview({ _tag: "Resolved" }, review('"f"')))).toBe(true);
    for (const text of [
      review('"f"', '"\\ud800"'),
      review('"\\udc00"'),
      review('"f", "extra": 1e400'),
      review('"f", "extra": -1e400'),
      review(`"f", "extra": 1${"0".repeat(400)}`),
      review('"f"').replace('"confidence": 70', '"confidence": 70.0'),
      review('"f"').replace('"confidence": 70', '"confidence": 7e1'),
      review(`"f", "extra": ${"[".repeat(130)}${"]".repeat(130)}`),
    ]) {
      expect(() => JSON.parse(text), text.slice(0, 80)).not.toThrow();
      expect(
        Result.isFailure(Reply.parseReview({ _tag: "Resolved" }, text)),
        text.slice(0, 120),
      ).toBe(true);
    }
  });

  it("refuses a field given twice where the shape it is given says a struct reads it", () => {
    const Two = Schema.Struct({ a: Schema.Number });
    const shape: Json.Shape = { _tag: "Struct", fields: { a: Json.ANY } };
    expect(Reply.parse('{"a":1,"a":2}')).toEqual(Result.succeed({ a: 2 }));
    expect(Reply.parse('{"a":1,"a":2}', shape)).toEqual(Result.fail("refused"));
    expect(Reply.replyJson(Two, { _tag: "Resolved" }, '{"a":1,"a":2}', shape)).toEqual(
      Result.fail("the agent's review does not parse"),
    );
    expect(Reply.replyJson(Two, { _tag: "Resolved" }, '{"a":1,"b":1,"b":2}', shape)).toEqual(
      Result.succeed({ a: 1 }),
    );
  });
});

describe("parseReview bounds what it keeps, where the Rust keeps it whole", () => {
  it("cuts every string to STRING_MAX bytes of UTF-8, a surrogate pair whole", () => {
    const utf8 = (s: string) => new TextEncoder().encode(s).length;
    const long = "😀".repeat(Reply.STRING_MAX);
    const r = ok(review([finding(long, { checked: [long] })], { summary: long }));
    expect(utf8(r.summary)).toBe(Reply.STRING_MAX);
    expect(utf8(r.findings[0]?.title ?? "")).toBe(Reply.STRING_MAX);
    expect(utf8(r.findings[0]?.checked[0] ?? "")).toBe(Reply.STRING_MAX);
    expect(r.summary.isWellFormed()).toBe(true);
  });

  it("keeps LIST_MAX checks and evidence files, CODE_MAX lines at each related and also_at place", () => {
    const n = 1_000;
    const many = <T>(f: (i: number) => T) => Array.from({ length: n }, (_, i) => f(i));
    const code = many((i) => ({ number: i, kind: "added", text: "x" }));
    const r = ok(
      review([
        finding("t", {
          checked: many((i) => `c${i}`),
          evidence: { command: "c", files: many((i) => `f${i}`) },
          related: [{ file: "a", line: 1, why: "w", code }],
          also_at: [{ file: "a", line: 1, code }],
        }),
      ]),
    ).findings[0];
    expect(r?.checked.length).toBe(Reply.LIST_MAX);
    expect(Option.map(r?.evidence ?? Option.none(), (e) => e.files.length)).toEqual(
      Option.some(Reply.LIST_MAX),
    );
    expect(r?.related[0]?.code.length).toBe(Reply.CODE_MAX);
    expect(r?.also_at[0]?.code.length).toBe(Reply.CODE_MAX);
  });

  it("keeps CODE_MAX code lines, PLACES_MAX related and also_at places, VOTES_MAX votes", () => {
    const n = 1_000;
    const many = (f: (i: number) => unknown) => Array.from({ length: n }, (_, i) => f(i));
    const r = ok(
      review([
        finding("t", {
          code: many((i) => ({ number: i, kind: "added", text: "x" })),
          related: many((i) => ({ file: "a", line: i, why: "w" })),
          also_at: many((i) => ({ file: "a", line: i })),
          verified: { needed: 2, votes: many(() => ({ verdict: "holds" })) },
        }),
      ]),
    ).findings[0];
    expect(r?.code.length).toBe(Reply.CODE_MAX);
    expect(r?.related.length).toBe(Reply.PLACES_MAX);
    expect(r?.also_at.length).toBe(Reply.PLACES_MAX);
    expect(Option.map(r?.verified ?? Option.none(), (v) => v.votes.length)).toEqual(
      Option.some(Reply.VOTES_MAX),
    );
  });

  it("cuts evidence too, within what the store keeps of it", () => {
    const output = "x".repeat(70 * 1024);
    const e = ok(review([finding("t", { evidence: { command: "c", output } })])).findings[0]
      ?.evidence;
    expect(Option.map(e ?? Option.none(), (v) => v.output.length)).toEqual(
      Option.some(Reply.STRING_MAX),
    );
  });
});

describe("parseReview finds the one review in an answer, where the Rust takes the first brace", () => {
  const one = review([finding("t")]);
  const fails = (text: string) => Result.isFailure(Reply.parseReview({ _tag: "Resolved" }, text));

  it("reads the review past braces in prose before it, after it, or both", () => {
    for (const text of [
      `I read {a} and wrote:\n${one}`,
      `${one}\nThat covers {b}.`,
      `Set {x: 1} {"not": "a review"} then ${one} and {y}`,
      `A quote "{ opens nothing, then ${one}`,
    ]) {
      expect(
        ok(text).findings.map((f) => f.title),
        text,
      ).toEqual(["t"]);
    }
    // A bracket in a string, after an escaped quote, does not close the review early.
    const quoted = review([finding('}] \\"}]', { finding: '\\\\"' })]);
    expect(ok(`See {a}: ${quoted}`).findings.map((f) => f.title)).toEqual(['}] \\"}]']);
  });

  it("only the outermost object counts: a review-shaped value inside a review is part of it", () => {
    const inner = review([finding("t")], { example: { summary: "x", findings: [] } });
    expect(ok(`See {a}: ${inner}`).summary).toBe("s");
  });

  it("never guesses between two reviews", () => {
    expect(fails(`First:\n${one}\nOr:\n${review([finding("u")])}`)).toBe(true);
    expect(fails(`${one} ${one}`)).toBe(true);
  });

  it("an answer with no object of the review's shape fails as the Rust's does", () => {
    expect(read({ _tag: "Resolved" }, 'I read {a} and {"summary": 1}')).toEqual({
      err: "the agent's review does not parse",
    });
    expect(read({ _tag: "Resolved" }, "No braces at all.")).toEqual({
      err: "the agent's review is not JSON",
    });
  });

  it("a hostile answer cannot make the search quadratic", () => {
    // No `{` here ever closes: without a bound, the search reads to the end from each of 200,000.
    const hostile = `${'{"k":'.repeat(200_000)}${one}`;
    const start = performance.now();
    expect(fails(hostile)).toBe(true);
    expect(performance.now() - start).toBeLessThan(2_000);
    // A few opens that never close cost a pass each, and the review after them reads.
    expect(ok(`${'{"a":"'.repeat(3)}${one}`).findings.length).toBe(1);
  });
});

describe("parseReview on hostile answers", () => {
  it("a reply nested a million deep fails to parse, without a stack overflow", () => {
    const deep = `{"summary": "s", "findings": [], "x": ${"[".repeat(1e6)}${"]".repeat(1e6)}}`;
    expect(read({ _tag: "Resolved" }, deep)).toEqual({ err: "the agent's review does not parse" });
  });

  it("a hundred thousand findings keep FINDINGS_MAX, the changes first", () => {
    const findings = Array.from({ length: 100_000 }, (_, i) =>
      finding(`n${i}`, { lean: i === 99_999 ? "change" : "fine" }),
    );
    const r = ok(review(findings));
    expect(r.findings.length).toBe(Reply.FINDINGS_MAX);
    expect(r.findings.at(-1)?.title).toBe("n99999");
    // A result, not a time: decoding 100,000 findings is slow on a loaded machine.
  }, 30_000);

  it("brackets in a string past an escaped quote are not nesting", () => {
    const brackets = "[".repeat(10_000);
    const text = `{"summary": "\\\\\\"${brackets}", "findings": []}`;
    expect(ok(text).summary).toBe(`\\"${brackets}`.slice(0, Reply.STRING_MAX));
  });

  it("a lone surrogate in the text itself does not parse, as no UTF-8 the Rust reads holds one", () => {
    const text = `{"summary": "a${String.fromCharCode(0xd800)}b", "findings": []}`;
    expect(read({ _tag: "Resolved" }, text)).toEqual({ err: "the agent's review does not parse" });
  });

  it("a key that names a prototype is only a key", () => {
    const r = ok('{"summary": "s", "findings": [], "__proto__": {"polluted": true}}');
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
    expect(r.summary).toBe("s");
  });
});
