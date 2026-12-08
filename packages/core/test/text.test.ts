import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import { CheckFailure } from "../src/checkFailure.ts";
import { keepable } from "../src/text.ts";

// `lib.rs` has no tests of these: they pin `keepable` and `CheckFailure`'s serde form.
describe("text", () => {
  it("keepableReplacesEveryNul", () => {
    expect(keepable("a\0b\0")).toBe("a\uFFFDb\uFFFD");
    expect(keepable("plain")).toBe("plain");
    expect(keepable("")).toBe("");
  });

  it("checkFailureSerializesAsAStruct", () => {
    const failure: CheckFailure = { name: "ci", details: "boom" };
    const json = `{"name":"ci","details":"boom"}`;
    expect(JSON.stringify(Schema.encodeSync(CheckFailure)(failure))).toBe(json);
    expect(Schema.decodeUnknownSync(CheckFailure)(JSON.parse(json))).toEqual(failure);
    expect(() => Schema.decodeUnknownSync(CheckFailure)({ name: "ci" })).toThrow();
  });
});
