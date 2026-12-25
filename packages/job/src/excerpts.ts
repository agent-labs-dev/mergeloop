// The code a review's findings carry: `job.rs`'s `hunks`, `diff_lines`, `file_lines` and
// `with_code`. A finding's place shows the PR's hunk that holds its line (or the first hunk, with
// no line); a line no hunk holds shows the file around it at the head; a related place always shows
// the file. At most `CODE_LINES` lines each, with `CODE_CONTEXT` of context.
//
// What it reads is the repository's and the reply's, both hostile: a path goes to git as a literal
// path, and what git prints is bounded (`git/run.ts`). Differs from the Rust on purpose: a diff
// past that bound, which the Rust reads whole, shows no lines, and the finding keeps its words.
import { type Review, Str } from "@mergeloop/core";
import * as Option from "effect/Option";
import * as Git from "./git/git.ts";
import { GitFailed } from "./git/run.ts";

/** How many lines of context a finding's code shows around what it is about. */
export const CODE_CONTEXT = 3;
/** The most lines of code a finding carries: a hunk can be long. */
export const CODE_LINES = 24;

type CodeLine = Review.CodeLine;

const line = (number: number, kind: Review.LineKind, text: string, hot = false): CodeLine => ({
  number: Option.some(number),
  kind,
  text,
  hot,
});

/** Unicode's `White_Space`, which Rust's `split_whitespace` splits on: not JavaScript's `\s`. */
const WHITE_SPACE = /[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/;

/** One more, as a `u32` does it in the Rust's release build: past the top it wraps to 0. */
const next = (n: number) => (n + 1) >>> 0;

/** A hunk header's start on one side: what follows its sign up to a comma, a `u32`, or 0. */
const start = (part: string | undefined, sign: string): number => {
  if (part === undefined || !part.startsWith(sign)) return 0;
  const n = part.slice(1).split(",")[0] ?? "";
  return /^\+?\d+$/.test(n) && Number(n) <= 0xffff_ffff ? Number(n) : 0;
};

/**
 * A unified diff's hunks, each line numbered on its own side: an added or kept line by the new
 * file, a removed one by the old.
 */
export const hunks = (diff: string): Array<Array<CodeLine>> => {
  const out: Array<Array<CodeLine>> = [];
  let [old, now] = [0, 0];
  for (const text of Str.lines(diff)) {
    if (text.startsWith("@@ ")) {
      const parts = text
        .slice(3)
        .split(WHITE_SPACE)
        .filter((p) => p !== "");
      old = start(parts[0], "-");
      now = start(parts[1], "+");
      out.push([]);
      continue;
    }
    const hunk = out.at(-1);
    if (hunk === undefined) continue;
    const rest = text.slice(1);
    switch (text[0]) {
      case "+":
        now = next(now);
        hunk.push(line((now - 1) >>> 0, "added", rest));
        break;
      case "-":
        old = next(old);
        hunk.push(line((old - 1) >>> 0, "removed", rest));
        break;
      case " ":
        old = next(old);
        now = next(now);
        hunk.push(line((now - 1) >>> 0, "context", rest));
        break;
      // `\ No newline at end of file`
      default:
    }
  }
  return out;
};

const numbered = (c: CodeLine, at: number) =>
  c.kind !== "removed" && Option.getOrUndefined(c.number) === at;

/** A file's lines around `at` at `rev`, or its first lines. */
export const fileLines = async (
  wt: string,
  rev: string,
  file: string,
  at: number | undefined,
): Promise<Array<CodeLine>> => {
  const text = await Git.showFile(wt, rev, file);
  if (text === undefined) return [];
  const all = Str.lines(text);
  const from = Math.max(at ?? 1, 1);
  const out: Array<CodeLine> = [];
  for (
    let i = Math.max(from - (CODE_CONTEXT + 1), 0);
    i < Math.min(from + CODE_CONTEXT, all.length);
    i++
  )
    out.push(line(i + 1, "context", all[i] as string, at === i + 1));
  return out;
};

/**
 * The PR's changes to `file` around `at`: the hunk that holds it, or the first hunk when it names
 * no line. A line no hunk holds shows the file there.
 */
export const diffLines = async (
  wt: string,
  base: string,
  head: string,
  file: string,
  at: number | undefined,
): Promise<Array<CodeLine>> => {
  let diff: string;
  try {
    diff = await Git.diffFile(wt, base, head, file);
  } catch (e) {
    // Past what a git may print: no lines, where the Rust reads it whole.
    if (e instanceof GitFailed && e.reason === "output") return [];
    throw e;
  }
  const all = hunks(diff);
  const hunk = at === undefined ? all[0] : all.find((h) => h.some((c) => numbered(c, at)));
  // Not changed by the PR: the lines as they are.
  if (hunk === undefined) return fileLines(wt, head, file, at);
  if (at === undefined) return hunk.slice(0, CODE_LINES);
  let lines = hunk;
  // The lines next to the one it is about, when the hunk is long.
  if (lines.length > CODE_LINES) {
    const i = Math.max(
      lines.findIndex((c) => numbered(c, at)),
      0,
    );
    const from = Math.min(Math.max(i - CODE_LINES / 2, 0), lines.length - CODE_LINES);
    lines = lines.slice(from, from + CODE_LINES);
  }
  return lines.map((c) => ({
    ...c,
    hot:
      c.kind === "added" &&
      Option.match(c.number, { onNone: () => false, onSome: (n) => Math.abs(n - at) <= 2 }),
  }));
};

/** Each finding, each other place it is, and what it relates to, with their code at `head`. */
export const withCode = async (
  wt: string,
  base: string,
  head: string,
  findings: ReadonlyArray<Review.Finding>,
): Promise<Array<Review.Finding>> => {
  const out: Array<Review.Finding> = [];
  for (const f of findings) {
    const at = (l: Option.Option<number>) => Option.getOrUndefined(l);
    const code = Option.isSome(f.file)
      ? await diffLines(wt, base, head, f.file.value, at(f.line))
      : f.code;
    const alsoAt: Array<Review.Place> = [];
    for (const p of f.also_at)
      alsoAt.push({ ...p, code: await diffLines(wt, base, head, p.file, at(p.line)) });
    const related: Array<Review.Related> = [];
    for (const r of f.related)
      related.push({ ...r, code: await fileLines(wt, head, r.file, at(r.line)) });
    out.push({ ...f, code, also_at: alsoAt, related });
  }
  return out;
};
