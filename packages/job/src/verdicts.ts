// How an answer to the author's reply, or a verifier's answer, ends: `withdraws` and `last_line`
// of `crates/resolver/src/lib.rs`, and `claim` and `vote` of `crates/resolver/src/vote.rs`.
import type { Review } from "@mergeloop/core";
import { Str, Verdict } from "@mergeloop/core";
import * as Option from "effect/Option";
import { bounded } from "./markers.ts";
import { whereIs } from "./review.ts";

// The verdicts and the last line, as core reads them for the review that takes an answer.
export const { DOES_NOT_HOLD, HOLDS, INTENDED, lastLine, STANDS, WITHDRAWN, withdraws } = Verdict;
const { lastSaying } = Verdict;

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
