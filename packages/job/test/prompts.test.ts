// The prompts and their markers, held to the Rust itself: `fixtures/prompts.rust.jsonl` is what
// the Rust's own functions render of `fixtures/prompts.inputs.jsonl`
// (`crates/resolver/src/fixtures.rs`, which fails while that copy is stale). Here the TypeScript
// renders the same inputs, and every entry must match byte for byte.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";
import * as Markers from "../src/markers.ts";
import * as Prompts from "../src/prompts.ts";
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
    default:
      throw new Error(`no renderer for ${e.fn}`);
  }
};

describe("the prompts, against the Rust", () => {
  it("every entry renders what the Rust renders, byte for byte", () => {
    expect(inputs.length).toBeGreaterThan(0);
    for (const e of inputs) {
      expect(rust.has(e.id), `${e.id}: not in prompts.rust.jsonl; run regenerate.sh`).toBe(true);
      expect(render(e), e.id).toBe(rust.get(e.id));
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
