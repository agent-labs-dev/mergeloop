// The code a review's findings carry, against what the Rust's `diff_lines`, `file_lines` and `hunks`
// make of the same cases on the `review` fixture repository (`crates/mergepatrol/src/job/fixtures.rs`
// writes `excerpts.rust.jsonl`).
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { Review } from "@mergeloop/core";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Excerpts from "../src/excerpts.ts";

const fixtures = new URL("./fixtures/", import.meta.url).pathname;
const json = (p: string) => JSON.parse(readFileSync(join(fixtures, p), "utf8"));

/** Code lines as the Rust's `json!` writes them: keys sorted. */
const written = (lines: ReadonlyArray<Review.CodeLine>) =>
  JSON.stringify(
    lines.map((l) => {
      const e = Schema.encodeSync(Review.CodeLine)(l) as Record<string, unknown>;
      return Object.fromEntries(
        Object.keys(e)
          .sort()
          .map((k) => [k, e[k]]),
      );
    }),
  );

interface Case {
  readonly hunks?: string;
  readonly diff?: string;
  readonly file?: string;
  readonly rev?: "main" | "pr";
  readonly line: number | null;
}

describe("a finding's code, against the Rust's on the same repository", () => {
  it("is what the Rust shows for every case", async () => {
    const cases = json("excerpts.inputs.json") as Array<Case>;
    const repos = json("git/repos.json") as Record<string, Record<string, string>>;
    const review = repos.review as Record<string, string>;
    const [base, head] = [review.main as string, review.pr as string];
    const rust = readFileSync(join(fixtures, "excerpts.rust.jsonl"), "utf8")
      .split("\n")
      .filter((l) => l !== "");
    expect(rust.length).toBe(cases.length);
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), "excerpts-")));
    try {
      execFileSync("git", ["clone", "-q", join(fixtures, "git/repos/review.bundle"), "repo"], {
        cwd: tmp,
      });
      const wt = join(tmp, "repo");
      for (const [i, c] of cases.entries()) {
        const line = c.line ?? undefined;
        const code =
          c.hunks !== undefined
            ? Excerpts.hunks(c.hunks).map((h) => JSON.parse(written(h)))
            : c.diff !== undefined
              ? JSON.parse(written(await Excerpts.diffLines(wt, base, head, c.diff, line)))
              : JSON.parse(
                  written(
                    await Excerpts.fileLines(
                      wt,
                      review[c.rev ?? "pr"] as string,
                      c.file ?? "",
                      line,
                    ),
                  ),
                );
        expect(JSON.stringify(code), JSON.stringify(c)).toBe(rust[i]);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("a hunk header at the top of a u32", () => {
  it("wraps its count, as the Rust's release build does (its test build stops on the overflow)", () => {
    const [hunk] = Excerpts.hunks(
      "@@ -4294967295 +4294967295 @@\n+the top\n+past it\n-the top\n-past it\n",
    );
    expect(hunk?.map((c) => Option.getOrUndefined(c.number))).toEqual([
      4294967295, 0, 4294967295, 0,
    ]);
  });
});

/** A clone of the review repository at its PR, for `body`. */
const withReview = async (body: (wt: string, base: string, head: string) => Promise<void>) => {
  const repos = json("git/repos.json") as Record<string, Record<string, string>>;
  const review = repos.review as Record<string, string>;
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "excerpts-")));
  try {
    execFileSync("git", ["clone", "-q", join(fixtures, "git/repos/review.bundle"), "repo"], {
      cwd: tmp,
    });
    const wt = join(tmp, "repo");
    execFileSync("git", ["checkout", "-q", "--detach", review.pr as string], { cwd: wt });
    await body(wt, review.main as string, review.pr as string);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
};

describe("a review's findings, with their code", () => {
  it("each place from the PR's diff, each related place from the head's file", async () => {
    await withReview(async (wt, base, head) => {
      const finding = Schema.decodeUnknownSync(Review.Finding)({
        title: "t",
        file: "a.txt",
        line: 5,
        confidence: 80,
        lean: "change",
        finding: "f",
        also_at: [{ file: "a.txt", line: 30 }],
        // Inside a hunk: a related place shows the file all the same, not the diff.
        related: [{ file: "a.txt", line: 5, why: "w" }],
      });
      const whole = Schema.decodeUnknownSync(Review.Finding)({
        title: "about the PR",
        confidence: 50,
        lean: "fine",
        finding: "f",
      });
      const [f, w] = await Excerpts.withCode(wt, base, head, [finding, whole]);
      expect(f?.code).toEqual(await Excerpts.diffLines(wt, base, head, "a.txt", 5));
      expect(f?.also_at[0]?.code).toEqual(await Excerpts.diffLines(wt, base, head, "a.txt", 30));
      expect(f?.related[0]?.code).toEqual(await Excerpts.fileLines(wt, head, "a.txt", 5));
      expect(f?.related[0]?.code).not.toEqual(f?.code);
      expect(f?.code.length).toBeGreaterThan(0);
      expect(w?.code).toEqual([]);
    });
  });

  it("shows no lines for a diff past what git may print, where the Rust reads it whole", async () => {
    await withReview(async (wt, base) => {
      const big = join(wt, "big.txt");
      writeFileSync(big, `${"x".repeat(1023)}\n`.repeat(17 * 1024));
      execFileSync("git", ["add", "big.txt"], { cwd: wt });
      execFileSync(
        "git",
        ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "big"],
        { cwd: wt },
      );
      expect(await Excerpts.diffLines(wt, base, "HEAD", "big.txt", 3)).toEqual([]);
    });
  }, 60_000);
});
