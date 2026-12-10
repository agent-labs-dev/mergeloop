// The pieces every route's shapes are made of: serde's integer widths and the path parameters of
// `crates/web/src`. A view's type is its JSON, snake_case and `null` where Rust has `None`, so
// a handler builds exactly what the dashboard reads.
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
 * The largest integer a JavaScript number holds exactly, 2^53 − 1. A Rust `u64` or `i64` past it
 * is carried as it (or its negative): no GitHub id or MergeLoop row comes near it, so a handler
 * answers it "no such", as the Rust answers the number it was given.
 */
export const BEYOND = Number.MAX_SAFE_INTEGER;

/**
 * An integer in a URL as `str::parse` reads it: optional sign (`+` alone for an unsigned), then
 * decimal digits only, from `min` to `max` (as `bigint`s, Rust's bounds). `Number` would also take
 * `1e2`, `0x10` or ` 7`, which Rust refuses.
 */
const parsed = (signed: boolean, min: bigint, max: bigint): Schema.Codec<number, string> =>
  Schema.String.check(
    Schema.isPattern(signed ? /^[+-]?[0-9]+$/ : /^\+?[0-9]+$/),
    Schema.makeFilter((s: string) => {
      const n = BigInt(s);
      return n >= min && n <= max
        ? undefined
        : `out of range for ${signed ? "i" : "u"}${max > 4_294_967_295n ? 64 : 32}`;
    }),
  ).pipe(
    Schema.decodeTo(
      Schema.Int.check(Schema.isBetween({ minimum: -BEYOND, maximum: BEYOND })),
      SchemaTransformation.transform({
        decode: (s: string) => {
          const n = BigInt(s);
          return n > BigInt(BEYOND) ? BEYOND : n < -BigInt(BEYOND) ? -BEYOND : Number(n);
        },
        encode: (n: number) => String(n),
      }),
    ),
  );

const U64_MAX = 18_446_744_073_709_551_615n;

/** A `u64` in a path or query, as axum reads it: `0` and a leading `+` too. */
export const U64Param: Schema.Codec<number, string> = parsed(false, 0n, U64_MAX);

/** A `u32` in a query. */
export const U32Param: Schema.Codec<number, string> = parsed(false, 0n, 4_294_967_295n);

/** An `i64` in a query. */
export const I64Param: Schema.Codec<number, string> = parsed(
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
export const PullNumber: Schema.Codec<number, string> = U64Param;

/** A workspace in a path: the Rust's `u64`, whose handler answers "no such workspace". */
export const InstallationId: Schema.Codec<number, string> = U64Param;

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
