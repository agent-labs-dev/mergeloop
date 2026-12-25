import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  defaultArray,
  defaultFalse,
  defaultString,
  defaultZero,
  nullishOr,
  nullOr,
  skipNone,
  U8,
  U32,
  U64,
} from "../src/serde.ts";

const accepts = (schema: Schema.Top, value: unknown): boolean =>
  Schema.decodeUnknownExit(schema as Schema.Codec<unknown, unknown>)(value)._tag === "Success";

describe("serde", () => {
  it("integerWidthsAcceptTheirRustRange", () => {
    for (const [schema, max] of [
      [U8, 255],
      [U32, 4_294_967_295],
      [U64, Number.MAX_SAFE_INTEGER],
    ] as const) {
      expect(accepts(schema, 0)).toBe(true);
      expect(accepts(schema, max)).toBe(true);
      // Past `U64`'s max, 2^53 − 1, a number is no longer exact, so it is refused too.
      expect(accepts(schema, max + 1)).toBe(false);
      expect(accepts(schema, -1)).toBe(false);
      expect(accepts(schema, 1.5)).toBe(false);
      expect(accepts(schema, "1")).toBe(false);
      expect(accepts(schema, null)).toBe(false);
    }
  });

  it("nullOrReadsNullOrAMissingKeyAndWritesNull", () => {
    const S = Schema.Struct({ x: nullOr(U32) });
    const decode = Schema.decodeUnknownSync(S);
    expect(decode({}).x).toEqual(Option.none());
    expect(decode({ x: null }).x).toEqual(Option.none());
    expect(decode({ x: 7 }).x).toEqual(Option.some(7));
    expect(accepts(S, { x: undefined })).toBe(false);
    expect(accepts(S, { x: -1 })).toBe(false);
    expect(Schema.encodeSync(S)({ x: Option.none() })).toEqual({ x: null });
    expect(Schema.encodeSync(S)({ x: Option.some(7) })).toEqual({ x: 7 });
  });

  it("nullishOrAlsoReadsUndefined", () => {
    const S = Schema.Struct({ x: nullishOr(U32) });
    const decode = Schema.decodeUnknownSync(S);
    expect(decode({}).x).toEqual(Option.none());
    expect(decode({ x: null }).x).toEqual(Option.none());
    expect(decode({ x: undefined }).x).toEqual(Option.none());
    expect(decode({ x: 7 }).x).toEqual(Option.some(7));
    expect(Schema.encodeSync(S)({ x: Option.none() })).toEqual({ x: null });
  });

  it("skipNoneLeavesTheKeyOut", () => {
    const S = Schema.Struct({ x: skipNone(Schema.String) });
    const decode = Schema.decodeUnknownSync(S);
    expect(decode({}).x).toEqual(Option.none());
    expect(decode({ x: null }).x).toEqual(Option.none());
    expect(decode({ x: "a" }).x).toEqual(Option.some("a"));
    expect(Schema.encodeSync(S)({ x: Option.none() })).toEqual({});
    expect(Schema.encodeSync(S)({ x: Option.some("a") })).toEqual({ x: "a" });
  });

  it("defaultsFillOnlyAMissingKey", () => {
    const S = Schema.Struct({
      a: defaultArray(Schema.String),
      s: defaultString,
      b: defaultFalse,
      n: defaultZero,
    });
    const decode = Schema.decodeUnknownSync(S);
    expect(decode({})).toEqual({ a: [], s: "", b: false, n: 0 });
    expect(decode({ a: ["x"], s: "y", b: true, n: 3 })).toEqual({
      a: ["x"],
      s: "y",
      b: true,
      n: 3,
    });
    // serde's `default` covers a missing key, not `null`.
    for (const key of ["a", "s", "b", "n"]) expect(accepts(S, { [key]: null })).toBe(false);
    expect(accepts(S, { n: 4_294_967_296 })).toBe(false);
    // Written back whole, defaults included.
    expect(Schema.encodeSync(S)(decode({}))).toEqual({ a: [], s: "", b: false, n: 0 });
  });
});
