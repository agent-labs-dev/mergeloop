// What a job hands back, checked on the runner's side before anything of it is believed: one
// answer, accepted with the files decoded or invalid with a reason, never in between.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "@effect/vitest";
import { Spend } from "@mergeloop/core";
import * as Handed from "../src/handed.ts";

const bytes = (s: string) => new TextEncoder().encode(s);
const json = (v: unknown) => bytes(JSON.stringify(v));

const result = (outcome: unknown = { type: "done" }, events: Array<unknown> = []) =>
  json({ outcome, events });

const line = { number: 1, kind: "added", text: "x" };
const finding = (more: Record<string, unknown> = {}) => ({
  title: "t",
  file: "a.ts",
  line: 1,
  confidence: 90,
  lean: "change",
  finding: "f",
  ...more,
});
const review = (findings: Array<unknown> = [finding()], summary = "s") =>
  json({ summary, findings });

const REBASE = { type: "rebase" } as const;
const FIX = { type: "fix_checks", failures: [] } as const;
const REVIEW = { type: "review" } as const;
const QUESTION = { type: "question" } as const;

const reason = (c: Handed.Checked<unknown>) => (c._tag === "Invalid" ? c.reason : "accepted");

describe("a job's result", () => {
  it("is accepted with what each task hands back, and nothing else", () => {
    expect(Handed.check(REBASE, { "result.json": result(), "result.bundle": "b" })).toMatchObject({
      _tag: "Accepted",
      result: { outcome: { type: "done" }, events: [] },
      bundle: "b",
    });
    expect(Handed.check(FIX, { "result.json": result(), "result.bundle": "b" })._tag).toBe(
      "Accepted",
    );
    const r = Handed.check(REVIEW, { "result.json": result(), "review.json": review() });
    expect(r._tag === "Accepted" && r.review?.findings.length).toBe(1);
    expect(
      Handed.check(QUESTION, { "result.json": result(), "answer.md": bytes("It holds.") }),
    ).toMatchObject({
      _tag: "Accepted",
      answer: "It holds.",
    });
    // Not done: only the result, which says why.
    expect(
      Handed.check(REBASE, { "result.json": result({ type: "failed", reason: "conflict" }) })._tag,
    ).toBe("Accepted");
  });

  it("is invalid without what the task needs, or with a file not of the task or its outcome", () => {
    const cases: Array<[Handed.Task, Handed.Files<string>, string]> = [
      [REBASE, {}, "no result.json"],
      [REBASE, { "result.json": result() }, "a done rebase has no result.bundle"],
      [FIX, { "result.json": result() }, "a done fix_checks has no result.bundle"],
      [REVIEW, { "result.json": result() }, "a done review has no review.json"],
      [QUESTION, { "result.json": result() }, "a done question has no answer.md"],
      [
        REBASE,
        { "result.json": result(), "result.bundle": "b", "answer.md": bytes("a") },
        "answer.md is not a rebase's",
      ],
      [
        REVIEW,
        { "result.json": result(), "review.json": review(), "result.bundle": "b" },
        "result.bundle is not a review's",
      ],
      [
        QUESTION,
        { "result.json": result(), "answer.md": bytes("a"), "review.json": review() },
        "review.json is not a question's",
      ],
      [
        REBASE,
        { "result.json": result({ type: "failed", reason: "r" }), "result.bundle": "b" },
        "result.bundle with a failed outcome",
      ],
      [
        REVIEW,
        { "result.json": result({ type: "timed_out", reason: "r" }), "review.json": review() },
        "review.json with a timed_out outcome",
      ],
    ];
    for (const [task, files, want] of cases)
      expect(reason(Handed.check(task, files)), want).toBe(want);
  });

  it("is invalid when result.json is not JSON as the Rust reads it, or not a result", () => {
    for (const [text, want] of [
      ["", "result.json is not JSON"],
      ["not json", "result.json is not JSON"],
      ['{"outcome":{"type":"done"},"events":[]} trailing', "result.json is not JSON"],
      ['prose {"outcome":{"type":"done"},"events":[]}', "result.json is not JSON"],
      [
        '{"outcome":{"type":"done"},"events":[{"kind":"\\ud800","message":"m"}]}',
        "result.json is not JSON",
      ],
      [
        `{"outcome":{"type":"done"},"events":${"[".repeat(200)}${"]".repeat(200)}}`,
        "result.json is nested past 127 levels",
      ],
      ['[{"outcome":{"type":"done"},"events":[]}]', "result.json is not a result"],
      ['{"x":{"outcome":{"type":"done"},"events":[]}}', "result.json is not a result"],
      ['{"outcome":{"type":"won"},"events":[]}', "result.json is not a result"],
      ['{"outcome":{"type":"done"}}', "result.json is not a result"],
    ] as const) {
      expect(
        reason(Handed.check(REBASE, { "result.json": bytes(text), "result.bundle": "b" })),
        text,
      ).toBe(want);
    }
    // A key is a string too.
    expect(
      reason(
        Handed.check(REBASE, {
          "result.json": bytes('{"outcome":{"type":"done"},"events":[],"a\\u0000":1}'),
        }),
      ),
    ).toBe("result.json holds a NUL");
    // Not UTF-8.
    expect(
      reason(Handed.check(REBASE, { "result.json": new Uint8Array([0x7b, 0xff, 0x7d]) })),
    ).toBe("result.json is not UTF-8");
  });

  it("is invalid past its bounds: events, kinds, message bytes, a NUL", () => {
    const ev = (kind: string, message = "m") => ({ kind, message });
    const ok = Array.from({ length: Handed.EVENTS_MAX }, () => ev("verify"));
    expect(
      Handed.check(REBASE, { "result.json": result(undefined, ok), "result.bundle": "b" })._tag,
    ).toBe("Accepted");
    for (const [events, want] of [
      [[...ok, ev("verify")], `more than ${Handed.EVENTS_MAX} events`],
      [[ev("made-up")], "an event of kind made-up"],
      [[ev("verify", "x".repeat(Handed.MESSAGE_MAX + 1))], "an event message past 8192 bytes"],
      // 2,731 characters of three bytes each: under 8 KiB in characters, over it in bytes.
      [[ev("verify", "€".repeat(2_731))], "an event message past 8192 bytes"],
      [[ev("verify", "a\u0000b")], "result.json holds a NUL"],
    ] as const) {
      expect(
        reason(
          Handed.check(REBASE, {
            "result.json": result(undefined, events as unknown as Array<unknown>),
            "result.bundle": "b",
          }),
        ),
      ).toBe(want);
    }
    expect(
      Handed.check(REBASE, {
        "result.json": result(undefined, [ev("verify", "x".repeat(Handed.MESSAGE_MAX))]),
        "result.bundle": "b",
      })._tag,
    ).toBe("Accepted");
  });

  it("takes event kinds the Rust job writes, and only those", () => {
    // Every literal kind in the Rust job's `event(...)` calls, its two outcome kinds, and the
    // spend events of each task.
    const rust = readFileSync(
      new URL("../../../crates/mergepatrol/src/job.rs", import.meta.url),
      "utf8",
    );
    const literal = [...rust.matchAll(/event\(\s*events,\s*"([a-z-]+)"/g)].map(
      (m) => m[1] as string,
    );
    const outcomes = [...rust.matchAll(/\(&spec\.\w+, "([a-z]+)"\)/g)].map((m) => m[1] as string);
    expect(outcomes).toEqual(["rebased", "fixed"]);
    expect([...Handed.KINDS].sort()).toEqual(
      [...new Set([...literal, ...outcomes, ...Spend.eventKinds()])].sort(),
    );
    // Every call names its kind in one of the forms read above, so a kind added another way
    // fails here rather than going unread: a literal, the outcome's, or the spend's.
    const calls = [...rust.matchAll(/(?<!fn )\bevent\(\s*events,\s*([^,]+),/g)].map((m) =>
      (m[1] as string).trim(),
    );
    expect(
      calls.filter((k) => !/^"[a-z-]+"$/.test(k) && k !== "done" && k !== "spend.kind()"),
    ).toEqual([]);
    expect([...rust.matchAll(/\bevent\(/g)].length).toBe(calls.length + 1);
    expect([...rust.matchAll(/JobEvent\s*\{/g)].length).toBe(1);
  });
});

describe("a review", () => {
  const check = (r: Uint8Array) =>
    Handed.check(REVIEW, { "result.json": result(), "review.json": r });

  it("is invalid past its bounds", () => {
    const many = (n: number, x: unknown) => Array.from({ length: n }, () => x);
    const place = { file: "b.ts", line: 2, code: [line] };
    for (const [findings, want] of [
      [
        many(Handed.Bounds.FINDINGS_MAX + 1, finding()),
        `more than ${Handed.Bounds.FINDINGS_MAX} findings`,
      ],
      [
        [finding({ code: many(Handed.Bounds.CODE_MAX + 1, line) })],
        "a finding's code past 200 lines",
      ],
      [
        [finding({ related: many(Handed.Bounds.PLACES_MAX + 1, { ...place, why: "w" }) })],
        "a finding past 20 related places",
      ],
      [
        [finding({ also_at: many(Handed.Bounds.PLACES_MAX + 1, place) })],
        "a finding past 20 other places",
      ],
      [
        [finding({ also_at: [{ ...place, code: many(Handed.Bounds.CODE_MAX + 1, line) }] })],
        "a place's code past 200 lines",
      ],
      [
        [
          finding({
            related: [{ ...place, why: "w", code: many(Handed.Bounds.CODE_MAX + 1, line) }],
          }),
        ],
        "a place's code past 200 lines",
      ],
      [[finding({ checked: many(Handed.Bounds.LIST_MAX + 1, "c") })], "a finding past 20 checks"],
      [
        [
          finding({
            evidence: {
              command: "c",
              output: "o",
              failed: true,
              files: many(Handed.Bounds.LIST_MAX + 1, "f"),
            },
          }),
        ],
        "evidence past 20 files",
      ],
      [
        [
          finding({
            verified: { needed: 2, votes: many(Handed.Bounds.VOTES_MAX + 1, { verdict: "holds" }) },
          }),
        ],
        "a panel past 9 votes",
      ],
    ] as const) {
      expect(reason(check(review(findings as unknown as Array<unknown>))), want).toBe(want);
    }
    const atBounds = finding({
      code: many(Handed.Bounds.CODE_MAX, line),
      related: many(Handed.Bounds.PLACES_MAX, {
        ...place,
        why: "w",
        code: many(Handed.Bounds.CODE_MAX, line),
      }),
      also_at: many(Handed.Bounds.PLACES_MAX, place),
      checked: many(Handed.Bounds.LIST_MAX, "c"),
    });
    expect(check(review([...many(Handed.Bounds.FINDINGS_MAX - 1, finding()), atBounds]))._tag).toBe(
      "Accepted",
    );
  });

  it("counts a string in bytes of UTF-8, everywhere, and refuses rather than cuts", () => {
    const max = Handed.Bounds.STRING_MAX;
    expect(check(review([finding({ finding: "x".repeat(max) })]))._tag).toBe("Accepted");
    for (const r of [
      review([finding({ finding: "x".repeat(max + 1) })]),
      // 5,462 characters, 16,386 bytes.
      review([finding({ finding: "€".repeat(5_462) })]),
      review([], "s".repeat(max + 1)),
      review([finding({ also_at: [{ file: "é".repeat(max), line: 1 }] })]),
      review([finding({ code: [{ ...line, text: "x".repeat(max + 1) }] })]),
    ]) {
      expect(reason(check(r))).toBe("review.json has a string past 16384 bytes");
    }
    expect(reason(check(review([finding({ title: "a\u0000" })])))).toBe("review.json holds a NUL");
  });

  it("is invalid when it is not one review as the Rust reads it", () => {
    for (const [text, want] of [
      ["prose", "review.json is not JSON"],
      ['{"summary":"s","findings":[]} and more', "review.json is not JSON"],
      ['{"summary":"s"}', "review.json is not a review"],
      ['{"summary":"s","findings":[{"title":"t"}]}', "review.json is not a review"],
      ['{"summary":"\\udc00","findings":[]}', "review.json is not JSON"],
      // A number serde reads as a float, where the review takes an integer.
      [
        '{"summary":"s","findings":[{"title":"t","file":null,"line":1.0,"confidence":1,"lean":"fine","finding":"f"}]}',
        "review.json is not a review",
      ],
      [
        '{"summary":"s","findings":[{"title":"t","file":null,"line":1.5,"confidence":1,"lean":"fine","finding":"f"}]}',
        "review.json is not a review",
      ],
    ] as const) {
      expect(reason(check(bytes(text))), text).toBe(want);
    }
  });
});

describe("an answer", () => {
  const check = (a: Uint8Array) =>
    Handed.check(QUESTION, { "result.json": result(), "answer.md": a });

  it("is UTF-8 of at most 60,000 characters, with no NUL", () => {
    // Characters, not UTF-16 units: each of these is two.
    expect(check(bytes("😀".repeat(Handed.ANSWER_MAX)))._tag).toBe("Accepted");
    expect(reason(check(bytes("x".repeat(Handed.ANSWER_MAX + 1))))).toBe(
      "answer.md past 60000 characters",
    );
    expect(reason(check(bytes("a\u0000b")))).toBe("answer.md holds a NUL");
    expect(reason(check(new Uint8Array([0x61, 0xc3])))).toBe("answer.md is not UTF-8");
    expect(reason(check(bytes("")))).toBe("answer.md is empty");
  });
});

// What this check holds a job to, past the types the files decode as: its own bounds on events
// and strings, and the task's files alone.
describe("stricter than the reader it replaces", () => {
  it("refuses events and strings past its bounds, and a file not of the task", () => {
    const events = Array.from({ length: Handed.EVENTS_MAX + 1 }, () => ({
      kind: "verify",
      message: "m",
    }));
    expect(
      Handed.check(REBASE, { "result.json": result(undefined, events), "result.bundle": "b" })._tag,
    ).toBe("Invalid");
    expect(
      Handed.check(REBASE, {
        "result.json": result(),
        "result.bundle": "b",
        "review.json": review(),
      })._tag,
    ).toBe("Invalid");
    expect(
      Handed.check(REVIEW, {
        "result.json": result(),
        "review.json": review([finding({ finding: "x".repeat(20_000) })]),
      })._tag,
    ).toBe("Invalid");
  });
});

describe("a key twice", () => {
  const big = "a".repeat(20_000);
  it("is refused when it hides a string past the bound or a NUL, whichever comes first", () => {
    for (const text of [
      `{"x":"${big}","x":"ok","outcome":{"type":"done"},"events":[]}`,
      '{"x":"a\\u0000b","x":"ok","outcome":{"type":"done"},"events":[]}',
    ]) {
      expect(
        Handed.check(REBASE, { "result.json": bytes(text), "result.bundle": "b" })._tag,
        text.slice(0, 40),
      ).toBe("Invalid");
    }
    for (const text of [
      `{"summary":"${big}","summary":"ok","findings":[]}`,
      '{"summary":"\\u0000","summary":"ok","findings":[]}',
    ]) {
      expect(
        Handed.check(REVIEW, { "result.json": result(), "review.json": bytes(text) })._tag,
        text.slice(0, 40),
      ).toBe("Invalid");
    }
  });

  it("is refused where the Rust's reader refuses a field twice", () => {
    for (const text of [
      '{"outcome":{"type":"failed","reason":"bad"},"outcome":{"type":"done"},"events":[]}',
      '{"outcome":{"type":"done"},"events":[{"kind":"made-up","kind":"verify","message":"m"}]}',
      '{"outcome":{"type":"failed","reason":"x","type":"done"},"events":[]}',
    ]) {
      expect(reason(Handed.check(REBASE, { "result.json": bytes(text) })), text).toMatch(
        /^result\.json has a field twice/,
      );
    }
    expect(
      reason(
        Handed.check(REVIEW, {
          "result.json": result(),
          "review.json": bytes('{"summary":"a","summary":"b","findings":[]}'),
        }),
      ),
    ).toMatch(/^review\.json has a field twice/);
  });

  // The Rust's evidence has no `truncated` and ignores it twice; the review as it is stored reads
  // it, so twice is refused here, as every other field of it is.
  it("is refused in a finding's evidence, what was cut included", () => {
    const evidence = { command: "c", output: "o", failed: true, truncated: ["output"] };
    const once = JSON.stringify({ summary: "s", findings: [finding({ evidence })] });
    const twice = once.replace(
      '"truncated":["output"]',
      '"truncated":["patch"],"truncated":["output"]',
    );
    expect(twice).not.toBe(once);
    expect(Handed.check(REVIEW, { "result.json": result(), "review.json": bytes(once) })._tag).toBe(
      "Accepted",
    );
    expect(
      reason(Handed.check(REVIEW, { "result.json": result(), "review.json": bytes(twice) })),
    ).toMatch(/^review\.json has a field twice/);
  });
});

describe("what the review found more", () => {
  it("refuses a BOM before the JSON, a key past the bound, and a string past it in the result", () => {
    expect(
      reason(
        Handed.check(REBASE, {
          "result.json": bytes(`\ufeff{"outcome":{"type":"done"},"events":[]}`),
        }),
      ),
    ).toBe("result.json is not JSON");
    const long = "k".repeat(Handed.Bounds.STRING_MAX + 1);
    expect(
      reason(
        Handed.check(REBASE, {
          "result.json": bytes(`{"${long}":1,"outcome":{"type":"done"},"events":[]}`),
        }),
      ),
    ).toBe("result.json has a string past 16384 bytes");
    expect(
      reason(
        Handed.check(REBASE, {
          "result.json": result({
            type: "failed",
            reason: "r".repeat(Handed.Bounds.STRING_MAX + 1),
          }),
        }),
      ),
    ).toBe("result.json has a string past 16384 bytes");
  });

  it("refuses a file not of the task whatever the outcome, and the task's file with any outcome but done", () => {
    expect(
      reason(
        Handed.check(REBASE, {
          "result.json": result({ type: "failed", reason: "r" }),
          "answer.md": bytes("a"),
        }),
      ),
    ).toBe("answer.md is not a rebase's");
    for (const type of ["unavailable", "over_turns"]) {
      expect(
        reason(
          Handed.check(REVIEW, {
            "result.json": result({ type, reason: "r" }),
            "review.json": review(),
          }),
        ),
      ).toBe(`review.json with a ${type} outcome`);
    }
  });

  it("refuses an answer of nothing but whitespace, as the job writes none", () => {
    for (const a of [bytes("   \n\t  "), bytes("\u0085"), bytes("\u3000\u2028")]) {
      expect(reason(Handed.check(QUESTION, { "result.json": result(), "answer.md": a }))).toBe(
        "answer.md is empty",
      );
    }
  });

  it("differs from the Rust on purpose: an answer of BOMs and whitespace alone is empty", () => {
    const bom = new Uint8Array([0xef, 0xbb, 0xbf]);
    for (const a of [bom, bytes(" \n\ufeff\t"), bytes("\ufeff\u0085\ufeff")]) {
      expect(reason(Handed.check(QUESTION, { "result.json": result(), "answer.md": a }))).toBe(
        "answer.md is empty",
      );
    }
    expect(
      Handed.check(QUESTION, { "result.json": result(), "answer.md": bytes("\ufeffyes") })._tag,
    ).toBe("Accepted");
  });
});

// What the Rust's own readers made of the same bytes (`crates/executor/tests/handed_fixtures.rs`).
describe("the files a job hands back, against the Rust's readers", () => {
  const fixtures = new URL("./fixtures/", import.meta.url);
  const lines = (name: string) =>
    readFileSync(new URL(name, fixtures), "utf8")
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => JSON.parse(l) as Record<string, string | boolean>);
  const inputs = lines("handed.inputs.jsonl");
  const rust = new Map(lines("handed.rust.jsonl").map((r) => [r.id, r.ok]));
  /** Whether the Rust's job takes each answer for none: what it would never write. */
  const empty = new Map(lines("handed.rust.jsonl").map((r) => [r.id, r.empty]));
  const done = bytes('{"outcome":{"type":"done"},"events":[]}');
  const read = (file: string, b: Uint8Array): Handed.Checked<unknown> => {
    if (file === "review.json")
      return Handed.check(REVIEW, { "result.json": done, "review.json": b });
    if (file === "answer.md")
      return Handed.check(QUESTION, { "result.json": done, "answer.md": b });
    const c = Handed.check(REBASE, { "result.json": b, "result.bundle": "b" });
    return reason(c).startsWith("result.bundle with")
      ? Handed.check(REBASE, { "result.json": b })
      : c;
  };
  /** Where this check is stricter than the Rust on purpose: its own bounds. */
  const BOUND = /is nested past 127 levels|holds a NUL|has a string past 16384 bytes/;
  /** The answer's own bound: at least one BOM, and nothing else but the Rust's whitespace. */
  const BOMS = /^\p{White_Space}*\ufeff[\ufeff\p{White_Space}]*$/u;

  it("agree on every one, but where a bound of this check refuses what the Rust takes", () => {
    expect(inputs.length).toBeGreaterThan(200);
    const differ: Array<string> = [];
    for (const e of inputs) {
      const b =
        typeof e.text === "string"
          ? bytes(e.text)
          : new Uint8Array(Buffer.from(e.hex as string, "hex"));
      const ours = read(e.file as string, b);
      const theirs = rust.get(e.id);
      if (theirs === undefined) throw new Error(`no Rust reading of ${e.id}`);
      // An answer the Rust's job would take for none is refused as empty, and besides those only
      // this check's own bound: one that holds a BOM and nothing else but whitespace.
      if (e.file === "answer.md" && theirs) {
        const none =
          empty.get(e.id) === true ||
          BOMS.test(new TextDecoder("utf-8", { ignoreBOM: true }).decode(b));
        if ((reason(ours) === "answer.md is empty") !== none)
          differ.push(
            `${e.id}: Rust ${empty.get(e.id) ? "takes it for none" : "writes it"}, this ${reason(ours)}`,
          );
        if (none) continue;
      }
      if ((ours._tag === "Accepted") === theirs) continue;
      if (theirs && BOUND.test(reason(ours))) continue;
      differ.push(`${e.id}: Rust ${theirs ? "reads it" : "refuses it"}, this ${reason(ours)}`);
    }
    expect(differ).toEqual([]);
  });

  // Following the data, not the source's text: a file the platform's parser takes (and so
  // `JSON.parse` under any spelling, `Schema.fromJsonString`, a Response's `json()`) and the Rust
  // refuses is refused only if the job's bytes reach nothing but the one reader.
  it("include files the platform's parser takes and the Rust refuses, every one refused", () => {
    const only = inputs.filter((e) => {
      if (e.file === "answer.md" || rust.get(e.id) !== false || typeof e.text !== "string")
        return false;
      try {
        JSON.parse(e.text);
        return true;
      } catch {
        return false;
      }
    });
    expect(only.length).toBeGreaterThan(100);
    for (const e of only)
      expect(read(e.file as string, bytes(e.text as string))._tag, String(e.id)).toBe("Invalid");
  });

  it("include a field given twice at every level, which both refuse where it is a field", () => {
    const twice = inputs.filter((e) => String(e.id).includes(" twice"));
    expect(twice.length).toBeGreaterThan(100);
    expect(twice.filter((e) => rust.get(e.id) === false).length).toBeGreaterThan(100);
  });
});
