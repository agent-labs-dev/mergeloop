// What a job's model calls cost, as the model proxy metered them: the one account of a job's
// spend that billing and the dashboard read. The proxy's record gives it once the job's calls have
// ended, the runner carries it in the result it delivers, and the requester writes it to history.
//
// The Rust read a job's spend from the `Spend` events the job itself wrote (`spend.ts`); those are
// now read only for what the meter cannot see (turns, whether a run did its task). Unlike the Rust,
// the tokens are kept by kind, so a later price can be put on them.
//
// A summary crosses from the runner to a requester, so it is read strictly (`decode`): every key
// it names and no other, every count a safe integer, the amount finite and not negative, the
// model's name bounded.
import type * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

/**
 * What a job's spend is counted in: dollars, for a priced model on the workspace's key; weighted
 * tokens (input, cache writes and five times the output), for a model with no price or a ChatGPT
 * plan, which bills no tokens.
 */
export const Unit = Schema.Literals(["usd", "tokens"]);
export type Unit = typeof Unit.Type;

/**
 * The longest model name a summary carries, in bytes of UTF-8: the one bound, which history's row
 * holds it to too.
 */
export const MODEL_MAX = 256;

/** Bytes of UTF-8 of `s`. */
export const bytesOf = (s: string): number => new TextEncoder().encode(s).length;

const Count = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }));
const Amount = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));

/** The tokens the provider reported, summed over the job's settled calls: `Price.Usage`'s kinds. */
export const Tokens = Schema.Struct({
  /** Input that neither hit nor wrote the cache. */
  input: Count,
  cacheRead: Count,
  cacheWrite: Count,
  cacheWriteLong: Count,
  output: Count,
});
export type Tokens = typeof Tokens.Type;

export const NO_TOKENS: Tokens = {
  input: 0,
  cacheRead: 0,
  cacheWrite: 0,
  cacheWriteLong: 0,
  output: 0,
};

const nothing = (t: Tokens) => Object.values(t).every((n) => n === 0);

export const Summary = Schema.Struct({
  /** `null` when no call was ever admitted: then nothing was spent. */
  unit: Schema.NullOr(Unit),
  /** Settled calls at what they cost, and cut ones at what they reserved, in `unit`. */
  amount: Amount,
  /** Of the settled calls only: a cut call's tokens were never reported. */
  tokens: Tokens,
  /** The job's model, as its grant names it. */
  model: Schema.String.check(
    Schema.isMinLength(1),
    Schema.makeFilter((m) =>
      bytesOf(m) <= MODEL_MAX ? undefined : `a model past ${MODEL_MAX} bytes of UTF-8`,
    ),
  ),
  /** Generation calls a provider refused. */
  refusals: Count,
  /** Generation calls the model answered. */
  responses: Count,
  /** Calls that ended without the provider's usage: each spent what it reserved. */
  cut: Count,
}).check(
  Schema.makeFilter((s) => {
    // No call admitted: nothing spent, answered or cut. A provider's refusal before any call was
    // admitted (no credential left) is the only count it may hold.
    if (
      s.unit === null &&
      (s.amount !== 0 || !nothing(s.tokens) || s.responses !== 0 || s.cut !== 0)
    )
      return "a spend, an answer or a cut with no call admitted";
    // Weighted tokens are whole.
    if (s.unit === "tokens" && !Number.isSafeInteger(s.amount))
      return "a token amount that is not a whole number";
    return undefined;
  }),
);
export type Summary = typeof Summary.Type;

/** `input` as a summary, or why not: unknown keys are refused, not dropped. */
export const decode = (input: unknown): Exit.Exit<Summary, Schema.SchemaError> =>
  Schema.decodeUnknownExit(Summary)(input, { onExcessProperty: "error" });

/** What the job cost in dollars: `null` when it is counted in tokens, for which there is no price. */
export const costUsd = (s: Pick<Summary, "unit" | "amount">): number | null =>
  s.unit === "tokens" ? null : s.amount;

/** The refund rule: a provider refused at least once, and no model ever answered. */
export const unavailable = (s: Pick<Summary, "refusals" | "responses">): boolean =>
  s.refusals > 0 && s.responses === 0;
