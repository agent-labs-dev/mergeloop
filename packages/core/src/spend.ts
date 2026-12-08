// What one agent run spent, as its job event tells it: `resolved` for a rebase's conflict, `fix`
// for failed checks, `reviewed` for a review or a question about one, and `unresolved`, `unfixed`
// or `unreviewed` when the run did not do its task. The job writes the message, the dashboard
// reads it back.
//
// Ported from `crates/core/src/spend.rs`. Event messages are stored data, so they are written and
// read exactly as Rust does: the cost as Rust's `{:.2}` rounds the exact `f64` (half to even, so
// `0.125` is `0.12` where `toFixed` gives `0.13`), and read back with Rust's `f64` and `u32`
// grammars, which `Number` and `parseInt` do not follow.
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { parseF64, parseU32 } from "./str.ts";

/**
 * Why the agent ran. Serialized as serde's `rename_all = "lowercase"`.
 *
 * - `rebase`: it resolved a conflict in a rebase.
 * - `fix`: it fixed failed checks.
 * - `review`: it reviewed a PR, or answered a question about its review.
 */
export const SpendTask = Schema.Literals(["rebase", "fix", "review"]);
export type SpendTask = typeof SpendTask.Type;

export const ALL_TASKS: ReadonlyArray<SpendTask> = SpendTask.literals;

const EVENT_KINDS: { readonly [T in SpendTask]: readonly [done: string, notDone: string] } = {
  rebase: ["resolved", "unresolved"],
  fix: ["fix", "unfixed"],
  review: ["reviewed", "unreviewed"],
};

/** The job event that tells of the run: whether it did its task, or not. */
export const eventKind = (task: SpendTask, done: boolean): string =>
  EVENT_KINDS[task][done ? 0 : 1];

/** Every event that tells of a run. */
export const eventKinds = (): Array<string> =>
  ALL_TASKS.flatMap((t) => [eventKind(t, true), eventKind(t, false)]);

export interface Spend {
  readonly task: SpendTask;
  /** Whether it did its task. A run that gave up, broke, or left a fix that fails still spent. */
  readonly done: boolean;
  /** The conflicted files, comma-separated. Empty for a fix. */
  readonly files: string;
  /** A `u32`. */
  readonly turns: number;
  /**
   * `None` when we have no price for its model, it ran on a ChatGPT plan, or it is from before
   * Codex runs were priced.
   */
  readonly costUsd: Option.Option<number>;
  /** `None` in events from before the job named them. */
  readonly model: Option.Option<string>;
  readonly effort: Option.Option<string>;
}

/** The event's kind. */
export const kind = (spend: Spend): string => eventKind(spend.task, spend.done);

/** The event's message: `a.rs, b.rs in 46 turns, $0.46, by claude-opus-5-5 at high effort`. */
export const message = (spend: Spend): string => {
  let m = "";
  if (spend.files !== "") m += `${spend.files} in `;
  m += `${spend.turns} turns`;
  if (Option.isSome(spend.costUsd)) m += `, $${formatFixed2(spend.costUsd.value)}`;
  if (Option.isSome(spend.model) && Option.isSome(spend.effort)) {
    m += `, by ${spend.model.value} at ${spend.effort.value} effort`;
  }
  return m;
};

/** The run an event tells of, if it tells of one. */
export const parse = (kind: string, message: string): Option.Option<Spend> => {
  const found = ALL_TASKS.flatMap((t) => [[t, true] as const, [t, false] as const]).find(
    ([t, done]) => eventKind(t, done) === kind,
  );
  if (found === undefined) return Option.none();
  const [task, done] = found;
  let rest = message;
  let model: Option.Option<string> = Option.none();
  let effort: Option.Option<string> = Option.none();
  const byParts = rsplitOnce(message, ", by ");
  if (byParts !== undefined) {
    const [before, by] = byParts;
    const at = by.endsWith(" effort")
      ? rsplitOnce(by.slice(0, -" effort".length), " at ")
      : undefined;
    if (at !== undefined) {
      rest = before;
      model = Option.some(at[0]);
      effort = Option.some(at[1]);
    }
  }
  let costUsd: Option.Option<number> = Option.none();
  const costParts = rsplitOnce(rest, ", $");
  if (costParts !== undefined) {
    const cost = parseF64(costParts[1]);
    if (Option.isSome(cost)) {
      rest = costParts[0];
      costUsd = cost;
    }
  }
  const counted = rest.endsWith(" turns")
    ? rest.slice(0, -" turns".length)
    : rest.endsWith(" turn")
      ? rest.slice(0, -" turn".length)
      : undefined;
  if (counted === undefined) return Option.none();
  const [files, turnsText] = rsplitOnce(counted, " in ") ?? ["", counted];
  const turns = parseU32(turnsText);
  if (Option.isNone(turns)) return Option.none();
  return Option.some({ task, done, files, turns: turns.value, costUsd, model, effort });
};

/** Rust's `str::rsplit_once`. */
const rsplitOnce = (s: string, sep: string): [string, string] | undefined => {
  const i = s.lastIndexOf(sep);
  return i < 0 ? undefined : [s.slice(0, i), s.slice(i + sep.length)];
};

/**
 * Rust's `format!("{:.2}", x)`: the exact value of the double rounded to two places, a tie going
 * to the even digit; `-` on any negative value, `-0.00` included; `NaN`, `inf` and `-inf`.
 */
const formatFixed2 = (x: number): string => {
  if (Number.isNaN(x)) return "NaN";
  const sign = x < 0 || Object.is(x, -0) ? "-" : "";
  if (!Number.isFinite(x)) return `${sign}inf`;
  // |x| = mantissa × 2^exponent, exactly.
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, Math.abs(x));
  const bits = view.getBigUint64(0);
  const biased = Number(bits >> 52n);
  const fraction = bits & 0xfffffffffffffn;
  const mantissa = biased === 0 ? fraction : fraction | (1n << 52n);
  const exponent = (biased === 0 ? 1 : biased) - 1075;
  // Hundredths, rounded half to even.
  let hundredths: bigint;
  if (exponent >= 0) {
    hundredths = (mantissa * 100n) << BigInt(exponent);
  } else {
    const den = 1n << BigInt(-exponent);
    const num = mantissa * 100n;
    const q = num / den;
    const twice = (num % den) * 2n;
    hundredths = twice > den || (twice === den && q % 2n === 1n) ? q + 1n : q;
  }
  const text = hundredths.toString().padStart(3, "0");
  return `${sign}${text.slice(0, -2)}.${text.slice(-2)}`;
};
