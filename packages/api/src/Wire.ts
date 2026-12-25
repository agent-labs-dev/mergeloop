// The pieces every route's shapes are made of: serde's integer widths and the path parameters of
// `crates/web/src`. A view's type is its JSON, snake_case and `null` where Rust has `None`, so
// a handler builds exactly what the dashboard reads.
import * as Data from "effect/Data";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

/** Rust's `u8`. */
export const U8: Schema.Codec<number> = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: 255 }),
);

/** Rust's `u32`. */
export const U32: Schema.Codec<number> = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: 4_294_967_295 }),
);

/** Rust's `u64` and `i64` as JSON numbers: safe integers. */
export const U64: Schema.Codec<number> = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
);
export const I64: Schema.Codec<number> = Schema.Int.check(
  Schema.isBetween({ minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER }),
);

/** Rust's `f64`. */
export const F64: Schema.Codec<number> = Schema.Finite;

/**
 * A Rust `u64` or `i64` that no JavaScript number holds exactly: past ±(2^53 − 1). It is no id of
 * anything MergeLoop keeps, so a handler can only answer it "no such", as the Rust answers the
 * number it was given; and it is no number, so it cannot be mistaken for an id or used as a key.
 * It keeps the digits it was given, which the typed client writes back.
 */
export class OutOfRange extends Data.Class<{ readonly digits: string }> {}

/** `OutOfRange` in a schema: a value of its own, which no argument's JSON type is. */
export const OutOfRangeValue: Schema.Codec<OutOfRange> = Schema.declare(
  (u): u is OutOfRange => u instanceof OutOfRange,
);

const sign = (signed: boolean) => (signed ? /^[+-]?[0-9]+$/ : /^\+?[0-9]+$/);

/** In `min`..`max`, Rust's bounds, as `str::parse` checks them. */
const inRange = (signed: boolean, min: bigint, max: bigint) =>
  Schema.makeFilter((s: string) => {
    const n = BigInt(s);
    return n >= min && n <= max
      ? undefined
      : `out of range for ${signed ? "i" : "u"}${max > 4_294_967_295n ? 64 : 32}`;
  });

/**
 * An integer in a URL as `str::parse` reads it: optional sign (`+` alone for an unsigned), then
 * decimal digits only, in Rust's bounds. `Number` would also take `1e2`, `0x10` or ` 7`, which
 * Rust refuses. A `u32` always fits a number.
 */
const small = (min: bigint, max: bigint): Schema.Codec<number, string> =>
  Schema.String.check(Schema.isPattern(sign(false)), inRange(false, min, max)).pipe(
    Schema.decodeTo(Schema.Int, SchemaTransformation.numberFromString),
  );

/** As `small`, for a `u64` or `i64`: past the safe integers, `OutOfRange`. */
const wide = (
  signed: boolean,
  min: bigint,
  max: bigint,
): Schema.Codec<number | OutOfRange, string> =>
  Schema.String.check(Schema.isPattern(sign(signed)), inRange(signed, min, max)).pipe(
    Schema.decodeTo(
      Schema.Union([Schema.Int, OutOfRangeValue]),
      SchemaTransformation.transform({
        decode: (s: string): number | OutOfRange => {
          const n = BigInt(s);
          const safe = BigInt(Number.MAX_SAFE_INTEGER);
          return n > safe || n < -safe ? new OutOfRange({ digits: s }) : Number(n);
        },
        encode: (n: number | OutOfRange) => (typeof n === "number" ? String(n) : n.digits),
      }),
    ),
  );

const U64_MAX = 18_446_744_073_709_551_615n;

/** A `u64` in a path or query, as axum reads it: `0` and a leading `+` too. */
export const U64Param: Schema.Codec<number | OutOfRange, string> = wide(false, 0n, U64_MAX);

/** A `u32` in a query. */
export const U32Param: Schema.Codec<number, string> = small(0n, 4_294_967_295n);

/** An `i64` in a query. */
export const I64Param: Schema.Codec<number | OutOfRange, string> = wide(
  true,
  -9_223_372_036_854_775_808n,
  9_223_372_036_854_775_807n,
);

/** A `bool` in a query, as serde reads one from a URL: `true` or `false` only. */
export const BoolParam: Schema.Codec<boolean, string> = Schema.Literals(["true", "false"]).pipe(
  Schema.decodeTo(
    Schema.Boolean,
    SchemaTransformation.transform({
      decode: (s) => s === "true",
      encode: (b): "true" | "false" => (b ? "true" : "false"),
    }),
  ),
);

/** A PR number in a path: the Rust's `u64`, whose handler answers one it does not know. */
export const PullNumber: Schema.Codec<number | OutOfRange, string> = U64Param;

/** A workspace in a path: the Rust's `u64`, whose handler answers "no such workspace". */
export const InstallationId: Schema.Codec<number | OutOfRange, string> = U64Param;

/** A path segment the handler reads whole: a seat's login, a provider. Its own answer refuses one it does not know. */
export const Segment: Schema.Codec<string> = Schema.String;

/**
 * An owner or repo name as one path segment: non-empty and slash-free, as `RepoName::parse`
 * requires. The router decodes `%2F` first, so `a%2Fb` is refused too and no two paths name
 * the same repo.
 */
export const RepoSegment: Schema.Codec<string> = Schema.String.check(Schema.isPattern(/^[^/]+$/));

export const RepoParams = { owner: RepoSegment, name: RepoSegment };

/** `{id}`: the workspace. */
export const WorkspaceParams = { id: InstallationId };

/** `{id}/repos/{owner}/{name}`. */
export const WorkspaceRepoParams = { id: InstallationId, ...RepoParams };

/** `{id}/repos/{owner}/{name}/pulls/{number}`. */
export const WorkspacePullParams = { ...WorkspaceRepoParams, number: PullNumber };

/** The JSON of a body the route takes whole, as `serde_json::Value` would: any JSON. */
export const JsonValue: Schema.Codec<Schema.Json> = Schema.Json;
