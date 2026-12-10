// Schemas for what serde reads and writes: Rust's integer widths, and the field attributes the
// port meets most. Internal: not exported from the package.
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** Rust's `u8`. */
export const U8 = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 }));

/** Rust's `u32`. */
export const U32 = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4_294_967_295 }));

/** Rust's `u64` and `usize`: a non-negative safe integer, so up to 2^53 − 1. */
export const U64 = Schema.Natural;

/** A plain `Option` field: written `null`, read from `null` or a missing key. */
export const nullOr = <S extends Schema.Constraint>(value: S) =>
  Schema.OptionFromNullOr(value).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null)));

/**
 * A plain `Option` field, as `nullOr`, that also reads a key holding `undefined` as `None`. JSON
 * holds no `undefined`, so serde never meets one.
 */
export const nullishOr = <S extends Schema.Constraint>(value: S) =>
  Schema.OptionFromOptionalNullOr(value, { onNoneEncoding: null });

/** `skip_serializing_if = "Option::is_none"`: `None` leaves the key out; read from `null` too. */
export const skipNone = <S extends Schema.Constraint>(value: S) =>
  Schema.OptionFromOptionalNullOr(value);

/** `#[serde(default)]` on a `Vec`: a missing key reads as `[]`; `null` does not. */
export const defaultArray = <S extends Schema.Constraint>(item: S) =>
  Schema.Array(item).pipe(Schema.withDecodingDefaultKey(Effect.succeed([])));

/** `#[serde(default)]` on a `String`: a missing key reads as `""`. */
export const defaultString = Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("")));

/** `#[serde(default)]` on a `bool`: a missing key reads as `false`. */
export const defaultFalse = Schema.Boolean.pipe(
  Schema.withDecodingDefaultKey(Effect.succeed(false)),
);

/** `#[serde(default)]` on a `u32`: a missing key reads as `0`. */
export const defaultZero = U32.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0)));
