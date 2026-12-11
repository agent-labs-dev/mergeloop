// The derivations' own rules, where no route of the table shows them: an argument type no route
// has yet, keys no answer holds yet, a status no handler answers yet.
import { describe, expect, it } from "@effect/vitest";
import * as Errors from "@mergeloop/api/errors";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { callError, fromRoute } from "../src/Call.ts";
import { stringify } from "../src/Json.ts";
import { argType } from "../src/Listing.ts";

describe("argType", () => {
  it("aNumberThatNeedNotBeWholeIsANumber", () => {
    expect(argType(Schema.Finite.ast)).toEqual({ type: "number" });
    expect(argType(Schema.Int.ast)).toEqual({ type: "integer" });
    expect(argType(Schema.NullOr(Schema.Number).ast)).toEqual({ type: "number" });
  });

  it("anIntegerCheckInsideAGroupIsAnInteger", () => {
    // `isInt32` is a group of checks, `isInt` within it.
    expect(argType(Schema.Number.check(Schema.isInt32()).ast)).toEqual({ type: "integer" });
  });

  it("oneLiteralIsAnEnumOfOne", () => {
    expect(argType(Schema.Literal("only").ast)).toEqual({ type: "string", enum: ["only"] });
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

describe("callError", () => {
  it("aRefusalOfAKindKeepsItsKindAndItsStatus", () => {
    expect(callError(Errors.refused("may_not_push", "no"))).toEqual({
      _tag: "Refused",
      refusal: "may_not_push",
      status: 403,
      text: "no",
    });
    expect(callError(Errors.refused("lost", "gone"))).toEqual({
      _tag: "Refused",
      refusal: "lost",
      status: 409,
      text: "gone",
    });
    expect(callError(new Errors.Unavailable({ message: "down" }))).toEqual({
      _tag: "Status",
      status: 503,
      text: "down",
    });
  });
});

describe("fromRoute", () => {
  it("onlyA2xxIsAnAnswer", () => {
    const at = (status: number) =>
      Effect.runSyncExit(
        fromRoute({ status, text: "t", refusal: undefined, retryAfter: undefined }),
      );
    expect(at(200)).toEqual(Exit.succeed("t"));
    expect(at(299)).toEqual(Exit.succeed("t"));
    expect(at(300)).toEqual(Exit.fail({ _tag: "Status", status: 300, text: "t" }));
    expect(at(199)).toEqual(Exit.fail({ _tag: "Status", status: 199, text: "t" }));
  });

  it("retryAfterIsWholeSecondsAsU64ReadsThem", () => {
    const at = (retryAfter: string) =>
      Effect.runSyncExit(fromRoute({ status: 503, text: "t", refusal: undefined, retryAfter }));
    expect(at("30s")).toEqual(Exit.fail({ _tag: "Status", status: 503, text: "t" }));
    expect(at("1.5")).toEqual(Exit.fail({ _tag: "Status", status: 503, text: "t" }));
    expect(at("-1")).toEqual(Exit.fail({ _tag: "Status", status: 503, text: "t" }));
    expect(at("18446744073709551616")).toEqual(
      Exit.fail({ _tag: "Status", status: 503, text: "t" }),
    );
    expect(at("+30")).toEqual(Exit.fail({ _tag: "Limited", status: 503, secs: 30, text: "t" }));
    expect(at(" 0 ")).toEqual(Exit.fail({ _tag: "Limited", status: 503, secs: 0, text: "t" }));
  });

  it("a503OrA429WithRetryAfterIsARateLimit", () => {
    const answer = (status: number) =>
      Effect.runSyncExit(
        fromRoute({ status, text: "slow down", refusal: undefined, retryAfter: " 30 " }),
      );
    // A 429 is MergeLoop's own limit, which the Rust has not: its `Retry-After` rides along too.
    expect(answer(429)).toEqual(
      Exit.fail({ _tag: "Limited", status: 429, secs: 30, text: "slow down" }),
    );
    expect(answer(503)).toEqual(
      Exit.fail({ _tag: "Limited", status: 503, secs: 30, text: "slow down" }),
    );
    expect(answer(500)).toEqual(Exit.fail({ _tag: "Status", status: 500, text: "slow down" }));
    expect(
      Effect.runSyncExit(
        fromRoute({ status: 503, text: "down", refusal: undefined, retryAfter: "soon" }),
      ),
    ).toEqual(Exit.fail({ _tag: "Status", status: 503, text: "down" }));
  });
});
