// The issues a PR closes. GitHub closes an issue named after a closing keyword in the PR's
// body, or in a commit message that lands on the default branch. A squash whose message drops
// the commit bodies loses the second, so the queue copies those into the body before it merges.
//
// Ported from `crates/core/src/closing.rs`. String handling follows Rust's `str` methods, not
// JavaScript's: whitespace is Unicode `White_Space`, case folding is ASCII-only, lines split as
// `str::lines` does, and sets order as `BTreeSet<String>` does (by code point).
import * as Option from "effect/Option";
import {
  asciiLowercase,
  compareCodePoints,
  lines,
  splitWhitespace,
  trimEnd,
  trimStart,
} from "./str.ts";

const KEYWORDS: ReadonlySet<string> = new Set([
  "close",
  "closes",
  "closed",
  "fix",
  "fixes",
  "fixed",
  "resolve",
  "resolves",
  "resolved",
]);

const trimEndMatches = (s: string, chars: string): string => {
  let n = s.length;
  while (n > 0 && chars.includes(s[n - 1] as string)) n--;
  return s.slice(0, n);
};

const splitOnce = (s: string, sep: string): [string, string] | undefined => {
  const i = s.indexOf(sep);
  return i < 0 ? undefined : [s.slice(0, i), s.slice(i + sep.length)];
};

/**
 * The issues `text` closes, each as `#N` for one in `repo` or `owner/name#N` for another.
 * GitHub reads no keyword inside code, fenced or inline.
 */
const closedIn = (text: string, repo: string): Set<string> => {
  const words = splitWhitespace(withoutCode(text));
  const refs = new Set<string>();
  for (let i = 0; i + 1 < words.length; i++) {
    const word = asciiLowercase(trimEndMatches(words[i] as string, ":"));
    if (!KEYWORDS.has(word)) continue;
    const ref = issueRef(words[i + 1] as string, repo);
    if (Option.isSome(ref)) refs.add(ref.value);
  }
  return refs;
};

type Fence = { readonly char: string; readonly length: number };

/**
 * `text` with its fenced blocks and inline code spans blanked out. A fence closes only on a
 * run of its own character at least as long as the one that opened it.
 */
const withoutCode = (text: string): string => {
  let prose = "";
  let fence: Fence | undefined;
  for (const line of lines(text)) {
    const run = fenceRun(line);
    if (fence === undefined && run !== undefined) {
      fence = run;
    } else if (fence !== undefined) {
      if (run !== undefined && run.char === fence.char && run.length >= fence.length) {
        fence = undefined;
      }
    } else {
      // Even-indexed pieces between backticks are prose; odd-indexed ones are code.
      line.split("`").forEach((piece, i) => {
        if (i % 2 === 0) prose += `${piece} `;
      });
    }
    prose += "\n";
  }
  return prose;
};

/** The fence character and run length a line starts with: three or more backticks or tildes. */
const fenceRun = (line: string): Fence | undefined => {
  const trimmed = trimStart(line);
  const c = trimmed[0];
  if (c !== "`" && c !== "~") return undefined;
  let length = 0;
  while (trimmed[length] === c) length++;
  return length >= 3 ? { char: c, length } : undefined;
};

const issueRef = (word: string, repo: string): Option.Option<string> => {
  const trimmed = trimEndMatches(word, ",.;)]");
  const split = splitOnce(trimmed, "#");
  if (split === undefined) return Option.none();
  const [ownerName, number] = split;
  if (number === "" || !/^[0-9]+$/.test(number)) return Option.none();
  if (ownerName === "" || asciiLowercase(ownerName) === asciiLowercase(repo)) {
    return Option.some(`#${number}`);
  }
  const parts = splitOnce(ownerName, "/");
  if (parts === undefined) return Option.none();
  const [owner, name] = parts;
  if (owner === "" || name === "" || name.includes("/")) return Option.none();
  return Option.some(`${asciiLowercase(ownerName)}#${number}`);
};

/**
 * `body` with a `Closes` line for each issue a commit in `messages` closes and `body` does not,
 * or `None` when it names them all. `repo` is `owner/name`.
 */
export const bodyClosingCommitIssues = (
  body: string,
  messages: Iterable<string>,
  repo: string,
): Option.Option<string> => {
  const named = closedIn(body, repo);
  const missing = new Set<string>();
  for (const message of messages) {
    for (const ref of closedIn(message, repo)) {
      if (!named.has(ref)) missing.add(ref);
    }
  }
  if (missing.size === 0) return Option.none();
  const closes = [...missing].sort(compareCodePoints).map((ref) => `Closes ${ref}`);
  const trimmed = trimEnd(body);
  const sep = trimmed === "" ? "" : "\n\n";
  return Option.some(`${trimmed}${sep}${closes.join("\n")}`);
};
