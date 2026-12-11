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
/** The most checks, and evidence files, a finding keeps. */
export const LIST_MAX = 20;
export const PLACES_MAX = 20;
export const VOTES_MAX = 9;

const NOT_JSON = "the agent's review is not JSON";
const NO_PARSE = "the agent's review does not parse";

const HEX4 = /^[0-9a-fA-F]{4}$/;
const NUMBER = /-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

/**
 * Whether serde_json would lex `json`: it reads every token before any is dropped or converted,
 * which JSON.parse does first. So, over the text itself, in one pass: no lone surrogate in any
 * string, escaped or raw, key or value, kept or overwritten by a later duplicate key; no number
 * outside a double's range; no nesting past `DEPTH_MAX`. What is not JSON at all is left to
 * JSON.parse.
 */
const lexes = (json: string): boolean => {
  if (!json.isWellFormed()) return false;
  let depth = 0;
  for (let i = 0; i < json.length; i++) {
    const c = json[i] as string;
    if (c === '"') {
      // An escaped high surrogate must be followed at once by an escaped low one.
      let high = false;
      for (i++; i < json.length && json[i] !== '"'; i++) {
        if (json[i] !== "\\") {
          if (high) return false;
          continue;
        }
        const e = json[++i];
        if (e !== "u") {
          if (high) return false;
          continue;
        }
        const hex = json.slice(i + 1, i + 5);
        if (!HEX4.test(hex)) return false;
        i += 4;
        const u = Number.parseInt(hex, 16);
        const isHigh = u >= 0xd800 && u < 0xdc00;
        const isLow = u >= 0xdc00 && u < 0xe000;
        if (high !== isLow) return false;
        high = isHigh;
      }
      if (high) return false;
    } else if (c === "-" || (c >= "0" && c <= "9")) {
      NUMBER.lastIndex = i;
      const token = NUMBER.exec(json)?.[0];
      if (token === undefined || !Number.isFinite(Number(token))) return false;
      i += token.length - 1;
    } else if (c === "{" || c === "[") {
      if (++depth > DEPTH_MAX) return false;
    } else if (c === "}" || c === "]") depth--;
  }
  return true;
};

/** A number serde reads as a float, which no field of a review takes. */
const FLOAT = Symbol("float");

/** Why a span holds no value: it is not JSON, or it is JSON that serde_json refuses. */
type NoValue = "not JSON" | "refused";

/**
 * `json`, nested no deeper than `DEPTH_MAX`, as serde_json reads it, each string made keepable
 * and cut to `STRING_MAX`: what it would not lex is refused, and a number with a fraction or an
 * exponent, or `-0`, is a float. Only what JSON.parse calls a syntax error is not JSON.
 */
const parse = (json: string): Result.Result<unknown, NoValue> => {
  const lexed = lexes(json);
  let value: unknown;
  try {
    value = JSON.parse(json, (_key, v, context?: { source?: string }) => {
      if (typeof v === "string") return bounded(v);
      const source = context?.source;
      if (typeof v === "number" && source !== undefined && /[.eE]|^-0$/.test(source)) {
        return FLOAT;
      }
      return v;
    });
  } catch (e) {
    return Result.fail(e instanceof SyntaxError ? "not JSON" : "refused");
  }
  return lexed ? Result.succeed(value) : Result.fail("refused");
};

/**
 * Where the brackets that open at `start` close, read past strings: `end` just past the close,
 * or -1 when they never do. `reached` is how far it read, and `deep` whether they nest past
 * `DEPTH_MAX` on the way.
 */
const closing = (s: string, start: number): { end: number; reached: number; deep: boolean } => {
  let depth = 0;
  let deep = false;
  let inString = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inString) {
      if (c === "\\") i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === "{" || c === "[") {
      if (++depth > DEPTH_MAX) deep = true;
    } else if ((c === "}" || c === "]") && --depth === 0) {
      return { end: i + 1, reached: i + 1, deep };
    }
  }
  return { end: -1, reached: s.length, deep };
};

/**
 * The one review among the outermost JSON objects in `text`, wherever prose puts braces around
 * it: none when there is none, or more than one. A well-formed object ends where its brackets
 * close, so each `{` is tried there. A span that is not JSON is prose, and is tried again from
 * the next `{`; an object serde_json refuses is passed over whole, so nothing inside it is read
 * in its place, and one nested past `DEPTH_MAX` is refused unread, whatever else it holds. Lexing and parsing a span cost no more than finding its close, which is what is counted: past
 * `4 × length` characters, it gives up, so a hostile answer cannot make it quadratic.
 */
const theOne = <A>(schema: Schema.Decoder<A>, text: string): Option.Option<A> => {
  let budget = 4 * text.length + 4_096;
  const found: Array<A> = [];
  for (let i = text.indexOf("{"); i >= 0 && found.length < 2; ) {
    if (budget <= 0) return Option.none();
    const { end, reached, deep } = closing(text, i);
    budget -= reached - i;
    const value =
      end < 0
        ? Result.fail<NoValue>("not JSON")
        : deep
          ? Result.fail<NoValue>("refused")
          : parse(text.slice(i, end));
    if (Result.isFailure(value)) {
      i = text.indexOf("{", value.failure === "refused" ? end : i + 1);
      continue;
    }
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
    // The Rust's error: had its reading, from the first `{` to the last, decoded, the search
    // would have found that object.
    onNone: () => {
      const start = text.indexOf("{");
      return Result.fail(start < 0 || start >= text.lastIndexOf("}") ? NOT_JSON : NO_PARSE);
    },
  });
};

/** A finding within the bounds a review keeps. */
const withinBounds = (f: Review.Finding): Review.Finding => ({
  ...f,
  checked: f.checked.slice(0, LIST_MAX),
  evidence: Option.map(f.evidence, (e) => ({ ...e, files: e.files.slice(0, LIST_MAX) })),
  code: f.code.slice(0, CODE_MAX),
  related: f.related.slice(0, PLACES_MAX).map((r) => ({ ...r, code: r.code.slice(0, CODE_MAX) })),
  also_at: f.also_at.slice(0, PLACES_MAX).map((a) => ({ ...a, code: a.code.slice(0, CODE_MAX) })),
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
