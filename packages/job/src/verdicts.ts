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

/** An answer's last line that says anything, as a verdict ends one. */
export const lastLine = (answer: string): Option.Option<string> => {
  const lines = Str.lines(answer);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = undressed(lines[i] as string);
    if (line !== "") return Option.some(line);
  }
  return Option.none();
};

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
 * abstains. Differs from the Rust on purpose: `why` is made keepable and cut to
 * `MAX_MARKER_VALUE`, where the Rust keeps it whole.
 */
export const vote = (answer: string): Review.Vote => {
  const last = lastLine(answer);
  const verdict = Option.isNone(last)
    ? undefined
    : Str.eqIgnoreAsciiCase(last.value, HOLDS)
      ? ("holds" as const)
      : Str.eqIgnoreAsciiCase(last.value, DOES_NOT_HOLD)
        ? ("does_not_hold" as const)
        : undefined;
  if (verdict === undefined) return { verdict: "abstained", why: bounded(Str.trim(answer)) };
  const body = Str.trimEnd(answer);
  const cut = body.lastIndexOf("\n");
  return { verdict, why: bounded(Str.trim(cut < 0 ? "" : body.slice(0, cut))) };
};
