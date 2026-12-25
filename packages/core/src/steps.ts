// Where a PR's time in the queue went, read from its events.
//
// Ported from `crates/core/src/steps.rs`. Seconds are `number`, an IEEE 754 double like Rust's
// `f64`, summed in the same order, so the times match the Rust to the bit.
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";

/**
 * A stretch of a PR's time in the queue. The event that begins one names it; the events within a
 * step, such as a job's, leave it as it is. Serialized as serde's `rename_all = "lowercase"`.
 *
 * - `waiting`: in line, behind other PRs or a batch that stopped.
 * - `held`: GitHub would not merge it yet.
 * - `rebasing`
 * - `checks`: its checks, or its batch's, running. Ends with the merge.
 * - `fixing`: the agent mending failed checks.
 */
export const Step = Schema.Literals(["waiting", "held", "rebasing", "checks", "fixing"]);
export type Step = typeof Step.Type;

/** Every step, in Rust's `Ord` order, which is also the order serde writes `StepTimes` in. */
export const ALL: ReadonlyArray<Step> = Step.literals;

export const name = (step: Step): string => step;

export const parse = (name: string): Option.Option<Step> =>
  Option.fromNullishOr(ALL.find((s) => s === name));

/** The step an event kind begins, if it begins one. */
const begunBy = (kind: string): Option.Option<Step> => {
  switch (kind) {
    case "enqueued":
    case "released":
    case "batch-stopped":
    case "batch-failed":
      return Option.some("waiting");
    case "held":
      return Option.some("held");
    case "rebasing":
      return Option.some("rebasing");
    case "published":
    case "rebase-skipped":
    case "rerunning":
    case "batch":
    case "batch-resumed":
      return Option.some("checks");
    case "fixing":
      return Option.some("fixing");
    default:
      return Option.none();
  }
};

/** The step a PR is in, from the kinds of its events, newest first. */
export const currentStep = (kinds: Iterable<string>): Option.Option<Step> => {
  for (const kind of kinds) {
    const step = begunBy(kind);
    if (Option.isSome(step)) return step;
  }
  return Option.none();
};

/**
 * Seconds in each step: Rust's `BTreeMap<Step, f64>`. `stepTimes` gives every step; one decoded
 * from JSON has the steps it names.
 */
export type StepTimes = { readonly [S in Step]?: number };

/** In `ALL` order, so the keys go out in the order serde writes them. */
const ordered = (times: StepTimes): StepTimes => {
  const out: { [S in Step]?: number } = {};
  for (const s of ALL) {
    const secs = times[s];
    if (secs !== undefined) out[s] = secs;
  }
  return out;
};

/**
 * `StepTimes` as serde reads and writes it: an object of seconds by step name, any subset of the
 * steps, keys in `ALL` order. Like serde, it rejects a key that names no step and a value that is
 * not a finite number.
 */
export const StepTimes = Schema.Record(Schema.String, Schema.Finite)
  .check(
    Schema.makeFilter((o) => {
      const unknown = Object.keys(o).find((k) => Option.isNone(parse(k)));
      return unknown === undefined ? undefined : `unknown variant \`${unknown}\``;
    }),
  )
  .pipe(
    Schema.decodeTo(Schema.Record(Step, Schema.optionalKey(Schema.Finite)), {
      decode: SchemaGetter.transform((o: { readonly [x: string]: number }) => ordered(o)),
      encode: SchemaGetter.transform(ordered),
    }),
  );

/**
 * `events` are one PR's, as `[Unix seconds, kind]` in order, from the time it joined the queue to
 * the time it left.
 */
export const stepTimes = (
  events: ReadonlyArray<readonly [at: number, kind: string]>,
): { readonly [S in Step]: number } => {
  const times = { waiting: 0, held: 0, rebasing: 0, checks: 0, fixing: 0 };
  let current: Option.Option<Step> = Option.none();
  let since = 0;
  for (const [at, kind] of events) {
    if (Option.isSome(current)) times[current.value] += at - since;
    since = at;
    current = Option.orElse(begunBy(kind), () => current);
  }
  return times;
};

/**
 * The JSON text `serde_json::to_string` writes for `times`: keys in `ALL` order, each number as
 * serde_json formats an `f64` (`15.0`, `1e+16`, `1e-7`), and `null` for one that is not finite.
 * `JSON.stringify` writes `15` and `10000000000000000` instead.
 */
export const toJson = (times: StepTimes): string => {
  const fields: Array<string> = [];
  for (const s of ALL) {
    const secs = times[s];
    if (secs !== undefined) fields.push(`"${s}":${formatF64(secs)}`);
  }
  return `{${fields.join(",")}}`;
};

/**
 * serde_json's `f64` format: the shortest digits that read back as the same number, as
 * JavaScript also finds them, laid out plainly for a decimal exponent from -5 to 16 and in
 * scientific notation otherwise, with `.0` on a whole number.
 */
const formatF64 = (x: number): string => {
  if (!Number.isFinite(x)) return "null";
  const sign = x < 0 || Object.is(x, -0) ? "-" : "";
  if (x === 0) return `${sign}0.0`;
  // The shortest round-trip digits and their exponent, from JavaScript's own shortest form.
  const [mantissa, exp] = Math.abs(x).toExponential().split("e") as [string, string];
  const digits = mantissa.replace(".", "");
  const n = digits.length;
  // The value is 0.digits × 10^kk.
  const kk = Number(exp) + 1;
  let body: string;
  if (n <= kk && kk <= 16) {
    body = `${digits}${"0".repeat(kk - n)}.0`;
  } else if (0 < kk && kk <= 16) {
    body = `${digits.slice(0, kk)}.${digits.slice(kk)}`;
  } else if (-5 < kk && kk <= 0) {
    body = `0.${"0".repeat(-kk)}${digits}`;
  } else {
    const e = kk - 1;
    const mant = n === 1 ? digits : `${digits[0]}.${digits.slice(1)}`;
    body = `${mant}e${e < 0 ? "-" : "+"}${Math.abs(e)}`;
  }
  return `${sign}${body}`;
};
