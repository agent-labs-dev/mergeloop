// How an agent's answer ends: its last line that says anything, and the verdict it gives.
// `withdraws` and `last_line` of `crates/resolver/src/lib.rs`: read by the job that writes an
// answer, and by the review that takes its delivery.
import * as Option from "effect/Option";
import * as Str from "./str.ts";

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
export const lastSaying = (answer: string): Option.Option<{ line: string; at: number }> => {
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
