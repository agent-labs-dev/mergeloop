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
 * An integer in a URL, in decimal digits only, from `minimum` to `maximum`: `Number` would also
 * take `1e2` or `0x10`, which axum's `u64` refuses.
 */
const decimal = (minimum: number, maximum: number): Schema.Codec<number, string> =>
  Schema.String.check(Schema.isPattern(/^[0-9]+$/)).pipe(
    Schema.decodeTo(
      Schema.Int.check(Schema.isBetween({ minimum, maximum })),
      SchemaTransformation.numberFromString,
    ),
  );

/** A `u64` in a path or query: `0` too, as axum reads it. */
export const U64Param: Schema.Codec<number, string> = decimal(0, Number.MAX_SAFE_INTEGER);

/** A `u32` in a query. */
export const U32Param: Schema.Codec<number, string> = decimal(0, 4_294_967_295);

/** An `i64` in a query. */
export const I64Param: Schema.Codec<number, string> = Schema.String.check(
  Schema.isPattern(/^[+-]?[0-9]+$/),
).pipe(
  Schema.decodeTo(
    Schema.Int.check(
      Schema.isBetween({ minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER }),
    ),
    SchemaTransformation.numberFromString,
  ),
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

/** A PR number: `PullStateView.number` is a u32. */
export const PullNumber: Schema.Codec<number, string> = decimal(1, 4_294_967_295);

/** A GitHub App installation id: a workspace. */
export const InstallationId: Schema.Codec<number, string> = decimal(1, Number.MAX_SAFE_INTEGER);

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
