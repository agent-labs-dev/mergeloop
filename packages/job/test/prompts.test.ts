// The prompts and their markers, held to the Rust itself: `fixtures/prompts.rust.jsonl` is what
// the Rust's own functions render of `fixtures/prompts.inputs.jsonl`
// (`crates/resolver/src/fixtures.rs`, which fails while that copy is stale). Here the TypeScript
// renders the same inputs, and every entry must match byte for byte.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "@effect/vitest";
import { Review, ReviewSettings } from "@mergeloop/core";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Markers from "../src/markers.ts";
import * as Prompts from "../src/prompts.ts";
import * as Question from "../src/question.ts";
import * as R from "../src/review.ts";
import * as Verdicts from "../src/verdicts.ts";
import { listed, type Verify } from "../src/verify.ts";

const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

type Input = Record<string, unknown> & { readonly id: string; readonly fn: string };

const inputs: ReadonlyArray<Input> = fixture("prompts.inputs.jsonl")
  .split("\n")
  .filter((l) => l !== "")
  .map((l) => JSON.parse(l) as Input);

const rust: ReadonlyMap<string, unknown> = new Map(
  fixture("prompts.rust.jsonl")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l) as { id: string; out: unknown })
    .map((o) => [o.id, o.out]),
);

const verify = (v: unknown): Verify =>
  v === "none"
    ? { _tag: "None" }
    : "configured" in (v as object)
      ? { _tag: "Configured", commands: (v as { configured: Array<string> }).configured }
      : { _tag: "Ci", commands: (v as { ci: Array<string> }).ci };

const orNull = (o: Option.Option<string>) => Option.getOrNull(o);

const answered = Schema.decodeUnknownSync(Schema.Array(Review.Answered));
const sentBack = Schema.decodeUnknownSync(Schema.Array(Review.SentBack));
const depth = Schema.decodeUnknownSync(ReviewSettings.Depth);
const aFinding = Schema.decodeUnknownSync(Review.Finding);
const encodeVote = Schema.encodeSync(Review.Vote);
const option = (v: unknown) => Option.fromNullishOr(v as string | null);

const scope = (v: unknown): R.Scope => {
  if (v === "whole") return { _tag: "Whole" };
  const o = v as { since?: string; approved?: string; queue?: Array<string> };
  if (o.since !== undefined) return { _tag: "Since", reviewed: o.since };
  if (o.approved !== undefined) return { _tag: "Approved", at: o.approved };
  return { _tag: "QueueCommits", commits: o.queue ?? [] };
};

const scopeJson = (s: R.Scope): unknown => {
  switch (s._tag) {
    case "Whole":
      return "whole";
    case "Since":
      return { since: s.reviewed };
    case "Approved":
      return { approved: s.at };
    case "QueueCommits":
      return { queue: s.commits };
  }
};

/** What the TypeScript renders of one input, as the Rust's fixture holds it. */
const render = (e: Input): unknown => {
  const str = (k: string) => e[k] as string;
  switch (e.fn) {
    case "verifySection":
      return Prompts.verifySection(verify(e.verify), str("after"));
    case "checksSection":
      return Prompts.checksSection(verify(e.verify));
    case "resolve":
      return Prompts.resolvePrompt({
        conflictedFiles: e.conflicted as Array<string>,
        prTitle: str("title"),
        prBody: str("body"),
        stopped:
          e.stopped === "merge"
            ? { _tag: "Merge" }
            : { _tag: "Replay", commitMessage: (e.stopped as { replay: string }).replay },
        trunk: str("trunk"),
        verify: verify(e.verify),
      });
    case "fix":
      return Prompts.fixPrompt({
        failures: e.failures as Array<{ name: string; details: string }>,
        prTitle: str("title"),
        prBody: str("body"),
        trunk: str("trunk"),
        verify: verify(e.verify),
      });
    case "gaveUp":
      return orNull(Markers.gaveUp(str("text")));
    case "newTitle":
      return orNull(Markers.newTitle(str("text")));
    case "commitSubject":
      return orNull(Markers.commitSubject(str("text")));
    case "answeredSection":
      return R.answeredSection(answered(e.answered));
    case "sentBackSection":
      return R.sentBackSection(sentBack(e.sentBack));
    case "scopeSection":
      return R.scopeSection(scope(e.scope));
    case "scopeOf":
      return scopeJson(R.scopeOf(option(e.approved), e.queue as Array<string>, option(e.reviewed)));
    case "belowSection":
      return R.belowSection(option(e.below));
    case "reportSection":
      return R.reportSection(depth(e.depth));
    case "evidenceSection":
      return R.evidenceSection(depth(e.depth));
    case "rerunSection":
      return R.rerunSection(depth(e.depth));
    case "panelSection":
      return R.panelSection(depth(e.depth));
    case "review":
      return R.reviewPrompt({
        base: str("base"),
        prTitle: str("title"),
        prBody: str("body"),
        trunk: str("trunk"),
        below: option(e.below),
        answered: answered(e.answered),
        sentBack: sentBack(e.sentBack),
        verify: verify(e.verify),
        scope: scope(e.scope),
        depth: depth(e.depth),
      });
    case "question":
      return Question.questionPrompt({
        base: str("base"),
        prTitle: str("title"),
        finding: aFinding(e.finding),
        question: str("question"),
        sentBack: e.sentBack as boolean,
      });
    case "verify":
      return Question.verifyPrompt({
        base: str("base"),
        prTitle: str("title"),
        claim: str("claim"),
      });
    case "claim":
      return Verdicts.claim(aFinding(e.finding));
    case "lastLine":
      return orNull(Verdicts.lastLine(str("text")));
    case "withdraws":
      return Option.getOrNull(Verdicts.withdraws(str("text")));
    case "vote":
      return encodeVote(Verdicts.vote(str("text")));
    default:
      throw new Error(`no renderer for ${e.fn}`);
  }
};

describe("the prompts, against the Rust", () => {
  it("every entry renders what the Rust renders, byte for byte", () => {
    expect(inputs.length).toBeGreaterThan(0);
    for (const e of inputs) {
      expect(rust.has(e.id), `${e.id}: not in prompts.rust.jsonl; run regenerate.sh`).toBe(true);
      expect(render(e), e.id).toStrictEqual(rust.get(e.id));
    }
    expect(rust.size).toBe(inputs.length);
  });

  // One digest over the whole set: it changes when either side does.
  it("the TypeScript's rendering of the whole set digests as the Rust's copy does", () => {
    const sha = (s: string) => createHash("sha256").update(s).digest("hex");
    const ours = inputs.map((e) => `${JSON.stringify({ id: e.id, out: render(e) })}\n`).join("");
    expect(sha(ours)).toBe(sha(fixture("prompts.rust.jsonl")));
  });

  // The branches found by reading the Rust (`crates/resolver/src/lib.rs`): each must have a
  // fixture entry that reaches it.
  it("every branch of every prompt and marker has an entry", () => {
    const branches: Record<string, ReadonlyArray<string>> = {
      "verify_section: Configured, Ci, None (resolve and fix)": [
        "verifySection/configured/resolve",
        "verifySection/ci/fix",
        "verifySection/none/resolve",
        "resolve/replay/two-files/configured",
        "fix/one-failure/ci",
        "fix/no-failures/none",
      ],
      "Verify::listed: none, one, several": [
        "verifySection/configured-empty/fix",
        "verifySection/ci-one/resolve",
        "verifySection/configured/fix",
      ],
      "checks_section: None, Ci, Configured": [
        "checksSection/none",
        "checksSection/ci",
        "checksSection/configured",
        "checksSection/configured-empty",
      ],
      "prompt: Stopped::Replay, Stopped::Merge": [
        "resolve/replay/two-files/configured",
        "resolve/merge/one-file/ci",
      ],
      "prompt: no file, one, several": [
        "resolve/replay/no-files/none",
        "resolve/merge/one-file/ci",
        "resolve/replay/two-files/configured",
      ],
      "fix_prompt: no failure, one, several; details trimmed as Rust trims": [
        "fix/no-failures/none",
        "fix/one-failure/ci",
        "fix/two-failures/configured",
      ],
      "markers: found, absent, empty, repeated, nested, mid-line, CRLF, U+0085, U+FEFF": [
        "gaveUp/found",
        "gaveUp/absent",
        "gaveUp/empty",
        "newTitle/empty",
        "commitSubject/empty",
        "newTitle/repeated",
        "commitSubject/nested",
        "gaveUp/mid-line",
        "newTitle/crlf",
        "commitSubject/nel-around",
        "gaveUp/bom-around",
        "newTitle/no-space",
      ],
      "answered_section: none; fine, a change; a place, the whole PR": [
        "answeredSection/none",
        "answeredSection/fine-and-change",
      ],
      "sent_back_section: none; resolved or not, with a reply or none; evidence failed or not, none":
        ["sentBackSection/none", "sentBackSection/every-reply"],
      "scope_section: Whole, Since, Approved, QueueCommits (some, none)": [
        "scopeSection/whole",
        "scopeSection/since",
        "scopeSection/approved",
        "scopeSection/queue-commits",
        "scopeSection/queue-empty",
      ],
      "Scope::of: approved first, then queue commits, then reviewed, else whole": [
        "scopeOf/all",
        "scopeOf/queue-and-reviewed",
        "scopeOf/queue",
        "scopeOf/reviewed",
        "scopeOf/nothing",
      ],
      "below_section: none, a branch": ["belowSection/none", "belowSection/some"],
      "report, evidence, rerun, panel sections: quick, standard, deep": [
        "reportSection/quick",
        "reportSection/standard",
        "reportSection/deep",
        "evidenceSection/standard",
        "evidenceSection/deep",
        "rerunSection/standard",
        "rerunSection/deep",
        "panelSection/quick",
        "panelSection/deep",
      ],
      "review_prompt: each scope and depth, with and without the sections": [
        "review/whole/standard/configured",
        "review/since/deep/ci/below/answered/sent-back",
        "review/approved/quick/none",
        "review/queue/standard",
      ],
      "question_prompt: sent back, a human's question; a place, the whole PR": [
        "question/sent-back",
        "question/human",
        "question/whole-pr",
      ],
      verify_prompt: ["verify"],
      "claim: places, the whole PR; values trimmed as Rust trims": [
        "claim/places",
        "claim/whole-pr",
      ],
      "last_line: none, blank, last, dressed, dressing-only lines after, CRLF, U+0085, U+FEFF": [
        "lastLine/empty",
        "lastLine/blank-lines",
        "lastLine/last",
        "lastLine/dressed",
        "lastLine/dressing-only-last",
        "lastLine/crlf",
        "lastLine/nel-around",
        "lastLine/bom-around",
        "lastLine/tab-inside-dressing",
      ],
      "withdraws: withdrawn, intended, stands, not last, none, ASCII case only": [
        "withdraws/last",
        "withdraws/intended",
        "withdraws/stands",
        "withdraws/not-last",
        "withdraws/empty",
        "withdraws/dressed",
        "withdraws/upper-folds-differ",
      ],
      "vote: holds, does not hold, abstains; why before the last line, or none": [
        "vote/holds",
        "vote/does-not-hold",
        "vote/stands",
        "vote/holds-alone",
        "vote/starred",
        "vote/crlf",
        "vote/non-ascii-case",
        "vote/upper-folds-differ",
      ],
    };
    const ids = new Set(inputs.map((e) => e.id));
    for (const [branch, want] of Object.entries(branches)) {
      for (const id of want) expect(ids.has(id), `${branch}: ${id}`).toBe(true);
    }
  });
});

describe("the markers", () => {
  // `a_new_title_is_read_from_its_line`
  it("aNewTitleIsReadFromItsLine", () => {
    const text = "It lacks a scope.\n  MERGEPATROL_RETITLE: fix(queue): keep the lane moving \n";
    expect(Markers.newTitle(text)).toEqual(Option.some("fix(queue): keep the lane moving"));
    expect(Markers.newTitle("MERGEPATROL_RETITLE:   ")).toEqual(Option.none());
    expect(Markers.newTitle("Fixed.")).toEqual(Option.none());
  });

  // `a_commit_subject_is_read_from_its_line`
  it("aCommitSubjectIsReadFromItsLine", () => {
    const text = "Dropped the export.\n  MERGELOOP_COMMIT: fix(auth): stop exporting Session\n";
    expect(Markers.commitSubject(text)).toEqual(Option.some("fix(auth): stop exporting Session"));
    expect(Markers.commitSubject("MERGELOOP_COMMIT: ")).toEqual(Option.none());
    expect(Markers.commitSubject("Fixed.")).toEqual(Option.none());
  });

  // `new_files_are_read_from_their_line`
  it("newFilesAreReadFromTheirLine", () => {
    const text = 'Added it.\n  MERGELOOP_NEW_FILES: ["src/a b.rs", "c.rs"]\nMERGELOOP_COMMIT: x';
    expect(Markers.newFiles(text)).toEqual(Option.some(["src/a b.rs", "c.rs"]));
    expect(Markers.newFiles("Fixed.")).toEqual(Option.none());
    expect(() => Markers.newFiles("MERGELOOP_NEW_FILES: src/a.rs")).toThrow("not a JSON list");
  });

  it("the marker names are the legacy ones, verbatim", () => {
    expect(Markers.GIVE_UP).toBe("MERGEPATROL_GIVE_UP:");
    expect(Markers.RETITLE).toBe("MERGEPATROL_RETITLE:");
    expect(Markers.COMMIT).toBe("MERGELOOP_COMMIT:");
  });

  // Differs from the Rust on purpose: what a marker carries is kept as a stored string must be,
  // a NUL as U+FFFD, and at most `MAX_MARKER_VALUE` bytes of UTF-8, cut between characters; the
  // Rust keeps it whole.
  it("each marker's value is keepable and bounded, in bytes, between characters", () => {
    const utf8 = (s: string) => new TextEncoder().encode(s).length;
    for (const [read, mark] of [
      [Markers.gaveUp, Markers.GIVE_UP],
      [Markers.newTitle, Markers.RETITLE],
      [Markers.commitSubject, Markers.COMMIT],
    ] as const) {
      expect(read(`${mark} a\u0000b`)).toEqual(Option.some("a\uFFFDb"));
      for (const ch of ["x", "é", "漢", "😀"]) {
        const kept = Option.getOrThrow(read(`${mark} ${ch.repeat(Markers.MAX_MARKER_VALUE)}`));
        expect(utf8(kept)).toBeLessThanOrEqual(Markers.MAX_MARKER_VALUE);
        expect(utf8(kept)).toBeGreaterThan(Markers.MAX_MARKER_VALUE - 4);
        expect(kept.isWellFormed()).toBe(true);
      }
      // A NUL becomes three bytes, and counts as three.
      const nuls = Option.getOrThrow(read(`${mark} ${"\u0000".repeat(Markers.MAX_MARKER_VALUE)}`));
      expect(utf8(nuls)).toBe(Markers.MAX_MARKER_VALUE - (Markers.MAX_MARKER_VALUE % 3));
      expect(read(`${mark} short`)).toEqual(Option.some("short"));
    }
  });

  it("a huge value is cut without being copied whole first", () => {
    const huge = "x".repeat(50_000_000);
    const start = performance.now();
    Markers.bounded(huge);
    expect(performance.now() - start).toBeLessThan(200);
  });

  it("hostile text: a large answer, control characters, the marker alone", () => {
    const noise = `${"noise line\n".repeat(200_000)}MERGEPATROL_GIVE_UP: the logs say nothing`;
    expect(Markers.gaveUp(noise)).toEqual(Option.some("the logs say nothing"));
    expect(Markers.newTitle("MERGEPATROL_RETITLE: a\u001b[31mred\u0007")).toEqual(
      Option.some("a\u001b[31mred\u0007"),
    );
    expect(Markers.gaveUp("MERGEPATROL_GIVE_UP:")).toEqual(Option.some(""));
    expect(Markers.newTitle("MERGEPATROL_RETITLE:")).toEqual(Option.none());
    expect(Markers.gaveUp("")).toEqual(Option.none());
  });
});

describe("the verdicts", () => {
  // `only_a_last_line_that_withdraws_withdraws_and_says_why`
  it("onlyALastLineThatWithdrawsWithdrawsAndSaysWhy", () => {
    const w = (a: string) => Option.getOrNull(Verdicts.withdraws(a));
    expect(w("The caller holds the lock.\n\nVERDICT: withdrawn\n")).toBe("wrong");
    expect(w("Fine.\n`verdict: withdrawn`")).toBe("wrong");
    expect(w("It retries forever by design.\nVERDICT: intended")).toBe("intended");
    expect(w("It still races.\nVERDICT: stands")).toBeNull();
    expect(w("VERDICT: withdrawn\nBut on second look it races.")).toBeNull();
    expect(w("")).toBeNull();
  });

  // `a_vote_is_its_last_line_and_anything_else_abstains`
  it("aVoteIsItsLastLineAndAnythingElseAbstains", () => {
    expect(Verdicts.vote("The header reaches it unchecked.\n\nVERDICT: holds\n")).toEqual({
      verdict: "holds",
      why: "The header reaches it unchecked.",
    });
    expect(Verdicts.vote("A middleware rejects it first.\n`verdict: does not hold`")).toEqual({
      verdict: "does_not_hold",
      why: "A middleware rejects it first.",
    });
    const second = Verdicts.vote("VERDICT: holds\nBut on second look a middleware stops it.");
    expect(second.verdict).toBe("abstained");
    expect(second.why).toContain("second look");
    expect(Verdicts.vote("").verdict).toBe("abstained");
    expect(Verdicts.vote("Reached.\n**VERDICT: holds.**").verdict).toBe("holds");
  });

  // `a_verifier_checks_a_recurring_finding_at_every_place`
  it("aVerifierChecksARecurringFindingAtEveryPlace", () => {
    const f = aFinding({
      kind: "security",
      title: "The token check compares with ==",
      file: "src/auth.rs",
      line: 41,
      confidence: 70,
      lean: "change",
      finding: "f",
      also_at: [{ file: "src/admin.rs", line: 7 }],
    });
    expect(Verdicts.claim(f)).toContain("where: src/auth.rs:41, src/admin.rs:7\n");
    expect(Verdicts.claim({ ...f, file: Option.none(), also_at: [] })).toContain(
      "where: the whole PR\n",
    );
  });

  it("a vote's why is kept bounded, where the Rust keeps it whole", () => {
    const long = "a\u0000".repeat(Markers.MAX_MARKER_VALUE);
    for (const answer of [long, `${long}\nVERDICT: holds`]) {
      const why = Verdicts.vote(answer).why;
      // "a" is one byte, the U+FFFD for each NUL three: four to a pair.
      expect(new TextEncoder().encode(why).length).toBe(Markers.MAX_MARKER_VALUE);
      expect(why.includes("\u0000")).toBe(false);
    }
  });

  it("a vote's why never repeats its verdict, where the Rust keeps it when punctuation follows", () => {
    expect(Verdicts.vote("Reached.\nVERDICT: holds\n**\n` . `")).toEqual({
      verdict: "holds",
      why: "Reached.",
    });
    expect(Verdicts.vote("A line.\r\nAnother.\r\n`verdict: does not hold`\n*")).toEqual({
      verdict: "does_not_hold",
      why: "A line.\r\nAnother.",
    });
  });

  it("a verdict after a million blank lines still reads", () => {
    const answer = `Reached.\nVERDICT: holds${"\n \t".repeat(1_000_000)}`;
    expect(Verdicts.vote(answer)).toEqual({ verdict: "holds", why: "Reached." });
    expect(Option.getOrNull(Verdicts.lastLine("`*. ".repeat(100_000)))).toBeNull();
  });
});

describe("the fixtures", () => {
  it("the inputs file is what inputs.ts writes", async () => {
    const { execFileSync } = await import("node:child_process");
    const written = execFileSync(
      process.execPath,
      [new URL("./fixtures/inputs.ts", import.meta.url).pathname],
      {
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
      },
    );
    expect(written).toBe(fixture("prompts.inputs.jsonl"));
  });

  it("no commands are listed as nothing", () => {
    expect(listed({ _tag: "None" })).toBe("");
    expect(listed({ _tag: "Ci", commands: [] })).toBe("");
  });
});
