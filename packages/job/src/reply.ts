// The review an agent replies with: `reply_json` of `crates/resolver/src/review.rs` and
// `parse_review` of `crates/mergepatrol/src/job.rs`. What the Rust reads, this reads alike;
// `test/reply.test.ts` holds it to the Rust's own output. Past that, it bounds what it keeps.
import { Review, Str } from "@mergeloop/core";
import { ReviewOutput } from "@mergeloop/protocol";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { bounded, MAX_MARKER_VALUE } from "./markers.ts";

/** How an agent's run ended. */
export type Outcome =
  | { readonly _tag: "Resolved" }
  /** It was not sure, or the work was not the PR's, and said why. */
  | { readonly _tag: "GaveUp"; readonly why: string }
  | { readonly _tag: "Failed" | "OverTurns" | "TimedOut" | "Unavailable"; readonly why: string };

/** Why there is no review: a run that hit a budget or the provider says which; else `Failed`. */
export type ReviewError =
  | { readonly _tag: "OverTurns" | "TimedOut" | "Unavailable"; readonly why: string }
  | { readonly _tag: "Failed"; readonly message: string };

/** The most findings a review keeps, so its summary fits GitHub. */
export const FINDINGS_MAX = 25;
/** serde_json's: a reply nested deeper does not parse. */
export const DEPTH_MAX = 127;
/** The most of any one string a review keeps: 16 KiB, in bytes of UTF-8. */
export const STRING_MAX = MAX_MARKER_VALUE;
export const CODE_MAX = 200;
export const PLACES_MAX = 20;
export const VOTES_MAX = 9;

const NOT_JSON = "the agent's review is not JSON";
const NO_PARSE = "the agent's review does not parse";

/** How deep `json` nests its arrays and objects, read past strings; stops past `DEPTH_MAX`. */
const tooDeep = (json: string): boolean => {
  let depth = 0;
  let inString = false;
  for (let i = 0; i < json.length; i++) {
    const c = json[i];
    if (inString) {
      if (c === "\\") i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === "{" || c === "[") {
      if (++depth > DEPTH_MAX) return true;
    } else if (c === "}" || c === "]") depth--;
  }
  return false;
};

/** A number serde reads as a float, which no field of a review takes. */
const FLOAT = Symbol("float");

/**
 * `json` as serde_json reads it, each string made keepable and cut to `STRING_MAX`: a lone
 * surrogate does not parse, and a number with a fraction or an exponent, or `-0`, is a float.
 */
const parse = (json: string): Result.Result<unknown, string> => {
  if (tooDeep(json)) return Result.fail(NO_PARSE);
  let broken = false;
  let value: unknown;
  try {
    value = JSON.parse(json, (key, v, context?: { source?: string }) => {
      if (!key.isWellFormed()) broken = true;
      if (typeof v === "string") {
        if (!v.isWellFormed()) broken = true;
        return bounded(v);
      }
      const source = context?.source;
      if (typeof v === "number" && source !== undefined && /[.eE]|^-0$/.test(source)) {
        return FLOAT;
      }
      return v;
    });
  } catch {
    return Result.fail(NO_PARSE);
  }
  return broken ? Result.fail(NO_PARSE) : Result.succeed(value);
};

/**
 * Where the brackets that open at `start` close, read past strings: `end` just past the close,
 * or -1 when they never do. `reached` is how far it read.
 */
const closing = (s: string, start: number): { end: number; reached: number } => {
  let depth = 0;
  let inString = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inString) {
      if (c === "\\") i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === "{" || c === "[") depth++;
    else if ((c === "}" || c === "]") && --depth === 0) return { end: i + 1, reached: i + 1 };
  }
  return { end: -1, reached: s.length };
};

/**
 * The one review among the outermost JSON objects in `text`, wherever prose puts braces around
 * it: none when there is none, or more than one. A well-formed object ends where its brackets
 * close, so each `{` is tried there; one that does not parse is tried again from the next `{`.
 * Past `4 × length` characters read, it gives up: a hostile answer cannot make it quadratic.
 */
const theOne = <A>(schema: Schema.Decoder<A>, text: string): Option.Option<A> => {
  let budget = 4 * text.length + 4_096;
  const found: Array<A> = [];
  for (let i = text.indexOf("{"); i >= 0 && found.length < 2; ) {
    if (budget <= 0) return Option.none();
    const { end, reached } = closing(text, i);
    budget -= reached - i;
    const value = end < 0 ? Result.fail(NO_PARSE) : parse(text.slice(i, end));
    if (Result.isFailure(value)) {
      i = text.indexOf("{", i + 1);
      continue;
    }
    budget -= end - i;
    const decoded = Schema.decodeUnknownResult(schema)(value.success);
    if (Result.isSuccess(decoded)) found.push(decoded.success);
    i = text.indexOf("{", end);
  }
  return found.length === 1 ? Option.some(found[0] as A) : Option.none();
};

/**
 * `reply_json`: the JSON an agent replied with, alone or in a code block, once it ran to the end.
 * Differs from the Rust on purpose: the reply is the one object in the answer that decodes, where
 * the Rust reads from the first `{` to the last `}`, so a brace in prose loses it. With none, or
 * two, the Rust's error stands. Where the Rust's read succeeds, this finds the same object.
 */
export const replyJson = <A>(
  schema: Schema.Decoder<A>,
  outcome: Outcome,
  text: string,
): Result.Result<A, string> => {
  if (outcome._tag === "GaveUp") return Result.fail(`the agent gave up: ${outcome.why}`);
  if (outcome._tag !== "Resolved") return Result.fail(`the agent failed: ${outcome.why}`);
  return Option.match(theOne(schema, text), {
    onSome: (a) => Result.succeed(a),
    onNone: () => {
      const start = text.indexOf("{");
      const end = text.lastIndexOf("}");
      if (start < 0 || start >= end) return Result.fail(NOT_JSON);
      return Result.flatMap(parse(text.slice(start, end + 1)), (value) =>
        Result.mapError(Schema.decodeUnknownResult(schema)(value), () => NO_PARSE),
      );
    },
  });
};

/** A finding within the bounds a review keeps. */
const withinBounds = (f: Review.Finding): Review.Finding => ({
  ...f,
  code: f.code.slice(0, CODE_MAX),
  related: f.related.slice(0, PLACES_MAX),
  also_at: f.also_at.slice(0, PLACES_MAX),
  verified: Option.map(f.verified, (v) => ({ ...v, votes: v.votes.slice(0, VOTES_MAX) })),
});

/**
 * `parse_review`: the review in the agent's answer, once it reviewed. Findings with no title go;
 * at most `FINDINGS_MAX` stay, the changes first; each is numbered and its confidence capped at
 * 100, then bounded.
 */
export const parseReview = (
  outcome: Outcome,
  text: string,
): Result.Result<ReviewOutput, ReviewError> => {
  if (
    outcome._tag === "Unavailable" ||
    outcome._tag === "TimedOut" ||
    outcome._tag === "OverTurns"
  ) {
    return Result.fail({ _tag: outcome._tag, why: outcome.why });
  }
  return Result.match(replyJson(ReviewOutput, outcome, text), {
    onFailure: (message) => Result.fail({ _tag: "Failed", message }),
    onSuccess: (output) => {
      const titled = output.findings.filter((f) => Str.trim(f.title) !== "");
      const findings = Review.mostFirst(titled, FINDINGS_MAX).map((f, i) =>
        withinBounds({ ...f, id: `f${i + 1}`, confidence: Math.min(f.confidence, 100) }),
      );
      return Result.succeed({ summary: output.summary, findings });
    },
  });
};

/** What a `ReviewError` says, as the Rust's error reads. */
export const describe = (e: ReviewError): string => (e._tag === "Failed" ? e.message : e.why);
