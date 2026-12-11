import { describe, expect, it } from "@effect/vitest";
import * as Result from "effect/Result";
import * as Json from "../src/json.ts";

// These are refused by this repo's serde_json build: see the matching number cases in
// packages/webhooks/test/fixtures/rust-table.json (json: false).
const outOfRange = ["1.7976931348623158e308", `17976931348623157${"0".repeat(292)}`];

describe("the range of numbers buffered by serde_json", () => {
  for (const number of outOfRange) {
    for (const sign of ["", "-"]) {
      const token = `${sign}${number}`;

      it(`refuses ${token.slice(0, 24)} in an untagged enum's buffer`, () => {
        expect(Json.read(token, { depth: 127 }, { _tag: "Buffered" })).toEqual(
          Result.fail({ _tag: "Serde" }),
        );
      });

      it(`refuses ${token.slice(0, 24)} nested in an internally tagged enum's buffer`, () => {
        const shape: Json.Shape = {
          _tag: "Tagged",
          tag: "type",
          variants: { done: {} },
        };
        expect(Json.read(`{"type":"done","extra":[${token}]}`, { depth: 127 }, shape)).toEqual(
          Result.fail({ _tag: "Serde" }),
        );
      });
    }
  }
});
