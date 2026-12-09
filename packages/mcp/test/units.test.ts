// The derivations' own rules, where no route of the table shows them: an argument type no route
// has yet, keys no answer holds yet, a status no handler answers yet.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { fromRoute } from "../src/Call.ts";
import { stringify } from "../src/Json.ts";
import { argType } from "../src/Listing.ts";

describe("argType", () => {
  it("aNumberThatNeedNotBeWholeIsANumber", () => {
    expect(argType(Schema.Finite.ast)).toEqual({ type: "number" });
    expect(argType(Schema.Int.ast)).toEqual({ type: "integer" });
    expect(argType(Schema.NullOr(Schema.Number).ast)).toEqual({ type: "number" });
  });

  it("aUnionOfLiteralsIsAnEnumAndNoOtherUnionIs", () => {
    expect(argType(Schema.Literals(["a", "b"]).ast)).toEqual({ type: "string", enum: ["a", "b"] });
    expect(() => argType(Schema.Union([Schema.Literal("a"), Schema.Number]).ast)).toThrow();
  });
});

describe("stringify", () => {
  it("writesKeysAsABTreeMapIteratesThem", () => {
    // By their bytes: a prefix first, an integer-like key in its place, upper case first.
    expect(stringify({ ab: 1, a: 2, "10": 3, "2": 4, B: 5 })).toBe(
      '{"10":3,"2":4,"B":5,"a":2,"ab":1}',
    );
    expect(stringify({ b: [{ d: 1, c: null }], a: "\n\u0001" })).toBe(
      '{"a":"\\n\\u0001","b":[{"c":null,"d":1}]}',
    );
  });

  it("anAbsentValueIsNoKey", () => {
    // A `Value` holds no `undefined`: a field left unset is not written.
    expect(stringify({ a: undefined, b: 1 })).toBe('{"b":1}');
  });
});

describe("fromRoute", () => {
  it("onlyA503WithRetryAfterIsARateLimit", () => {
    const answer = (status: number) =>
      Effect.runSyncExit(
        fromRoute({ status, text: "slow down", refusal: undefined, retryAfter: " 30 " }),
      );
    expect(answer(429)).toEqual(Exit.fail({ _tag: "Status", status: 429, text: "slow down" }));
    expect(answer(503)).toEqual(Exit.fail({ _tag: "Limited", secs: 30, text: "slow down" }));
    expect(
      Effect.runSyncExit(
        fromRoute({ status: 503, text: "down", refusal: undefined, retryAfter: "soon" }),
      ),
    ).toEqual(Exit.fail({ _tag: "Status", status: 503, text: "down" }));
  });
});
