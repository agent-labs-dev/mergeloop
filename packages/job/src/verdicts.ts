// How an answer to the author's reply, or a verifier's answer, ends: `withdraws` and `last_line`
// of `crates/resolver/src/lib.rs`, and `claim` and `vote` of `crates/resolver/src/vote.rs`.
import type { Review } from "@mergeloop/core";
import { Str } from "@mergeloop/core";
import * as Option from "effect/Option";
import { bounded } from "./markers.ts";
import { whereIs } from "./review.ts";

export const WITHDRAWN = "VERDICT: withdrawn";
export const INTENDED = "VERDICT: intended";
export const STANDS = "VERDICT: stands";
export const HOLDS = "VERDICT: holds";
export const DOES_NOT_HOLD = "VERDICT: does not hold";

const DRESSING = "`*. ";

/** A line trimmed as Rust trims, then of the backticks, stars, dots and spaces at its ends. */
const undressed = (line: string): string => {
  const s = Str.trim(line);
  let start = 0;
  let end = s.length;
  while (start < end && DRESSING.includes(s[start] as string)) start++;
  while (end > start && DRESSING.includes(s[end - 1] as string)) end--;
  return s.slice(start, end);
};

/**
 * An answer's last line that says anything, and where it starts: lines split on `\n`, as Rust's
 * `lines` splits them (a `\r` before it is whitespace, which `undressed` trims).
 */
const lastSaying = (answer: string): Option.Option<{ line: string; at: number }> => {
  let end = answer.length;
  while (end >= 0) {
    const at = end === 0 ? 0 : answer.lastIndexOf("\n", end - 1) + 1;
    const line = undressed(answer.slice(at, end));
    if (line !== "") return Option.some({ line, at });
    if (at === 0) break;
    end = at - 1;
  }
  return Option.none();
};

/** An answer's last line that says anything, as a verdict ends one. */
export const lastLine = (answer: string): Option.Option<string> =>
  Option.map(lastSaying(answer), (l) => l.line);

/** Whether an answer to the author's reply withdraws the finding, and why: its last line says. */
export const withdraws = (answer: string): Option.Option<"wrong" | "intended"> =>
  Option.flatMap(lastLine(answer), (last) =>
    Str.eqIgnoreAsciiCase(last, WITHDRAWN)
      ? Option.some("wrong" as const)
      : Str.eqIgnoreAsciiCase(last, INTENDED)
        ? Option.some("intended" as const)
        : Option.none(),
  );

/**
 * What a finding claims, as a verifier reads it: what and where, what it saw, and the change it
 * asks for. Not how the reviewer got there.
 */
export const claim = (f: Review.Finding): string =>
  `kind: ${f.kind}\ntitle: ${Str.trim(f.title)}\nwhere: ${whereIs(f)}\n` +
  `finding: ${Str.trim(f.finding)}\nsuggestion: ${Str.trim(f.suggestion)}`;

/**
 * The vote in a verifier's answer: its last line, with the rest as why. An answer with no verdict
 * abstains. Differs from the Rust on purpose: `why` is what comes before the verdict's line, where
 * the Rust's repeats the verdict when only punctuation lines follow it; and it is made keepable
 * and cut to `MAX_MARKER_VALUE`, where the Rust keeps it whole.
 */
export const vote = (answer: string): Review.Vote => {
  const last = lastSaying(answer);
  const verdict = Option.isNone(last)
    ? undefined
    : Str.eqIgnoreAsciiCase(last.value.line, HOLDS)
      ? ("holds" as const)
      : Str.eqIgnoreAsciiCase(last.value.line, DOES_NOT_HOLD)
        ? ("does_not_hold" as const)
        : undefined;
  if (verdict === undefined || Option.isNone(last)) {
    return { verdict: "abstained", why: bounded(Str.trim(answer)) };
  }
  return { verdict, why: bounded(Str.trim(answer.slice(0, last.value.at))) };
};
