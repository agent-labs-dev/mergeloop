import { describe, expect, it } from "@effect/vitest";
import * as Result from "effect/Result";
import * as Json from "../src/json.ts";

// Where serde_json, as this repo builds it, puts the end of a double's range, on both sides of it.
// Each verdict is the Rust's: test/fixtures/handed.ts sends every token through the Rust's readers
// and handed.test.ts holds this reader to what handed.rust.jsonl records of them.
const zeros = (n: number) => "0".repeat(n);
const MAX_DIGITS =
  "179769313486231570814527423731704356798070567525844996598917476803157260780028538760589558632766878171540458953514382464234321326889464182768467546703537516986049910576551282076245490090389328944075868508455133942304583236903222948165808559332123348274797826204144723168738177180919299881250404026184124858368";
const TOKENS: ReadonlyArray<readonly [string, "read" | "refused"]> = [
  ["1.7976931348623156e308", "read"],
  ["1.7976931348623157e308", "read"],
  ["1.7976931348623158e308", "refused"],
  ["1.7976931348623159e308", "refused"],
  ["1.797693134862315e308", "read"],
  ["1.79769313486231570e308", "read"],
  ["1.7976931348623157E+308", "read"],
  ["0.17976931348623157e309", "read"],
  ["0.17976931348623158e309", "refused"],
  ["17976931348623156e292", "read"],
  ["17976931348623157e292", "read"],
  ["17976931348623158e292", "refused"],
  [`17976931348623156${zeros(292)}`, "read"],
  [`17976931348623157${zeros(292)}`, "refused"],
  [`17976931348623158${zeros(292)}`, "refused"],
  [`17976931348623157${zeros(292)}.0`, "refused"],
  [`17976931348623157${zeros(291)}.9`, "read"],
  [MAX_DIGITS, "refused"],
  [`${MAX_DIGITS.slice(0, -1)}9`, "refused"],
  [`${MAX_DIGITS}0`, "refused"],
  ["1e308", "read"],
  ["1e309", "refused"],
  ["10e307", "read"],
  ["100e307", "refused"],
  ["1.8e308", "refused"],
  ["2e308", "refused"],
  ["18446744073709551615e289", "refused"],
  ["18446744073709551616e289", "refused"],
  ["18446744073709551616.1e289", "refused"],
  [`18446744073709551616${zeros(289)}`, "refused"],
  ["1e2147483647", "refused"],
  ["1e2147483648", "refused"],
  ["0e2147483648", "read"],
  ["0.0e99999999999", "read"],
  ["1e-2147483648", "read"],
  ["1e-2147483649", "read"],
  ["1e-400", "read"],
  ["4.9e-324", "read"],
  [`0.${zeros(400)}1e700`, "read"],
  [`0.${zeros(400)}1e800`, "refused"],
  ["0e400", "read"],
  ["0.0e400", "read"],
  [`1e${"9".repeat(400)}`, "refused"],
  [`0e${"9".repeat(400)}`, "read"],
  [`1e-${"9".repeat(400)}`, "read"],
];

describe("the end of a double's range, as serde_json reads it", () => {
  for (const [number, verdict] of TOKENS) {
    for (const token of [number, `-${number}`]) {
      const label = token.length > 40 ? `${token.slice(0, 20)}..${token.slice(-6)}` : token;
      it(`${verdict === "read" ? "reads" : "refuses"} ${label} where it is buffered, and ignores it elsewhere`, () => {
        expect(Json.inRange(token)).toBe(verdict === "read");
        const buffered = Json.read(token, { depth: 127 }, { _tag: "Buffered" });
        if (verdict === "read") expect(Result.isSuccess(buffered)).toBe(true);
        else expect(buffered).toEqual(Result.fail({ _tag: "Serde" }));
        expect(
          Result.isSuccess(
            Json.read(`{"x":${token}}`, { depth: 127 }, { _tag: "Struct", fields: {} }),
          ),
        ).toBe(true);
      });
    }
  }
});
