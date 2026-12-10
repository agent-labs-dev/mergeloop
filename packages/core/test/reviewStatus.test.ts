import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as ReviewStatus from "../src/reviewStatus.ts";

// `review.rs` has no test of `ReviewStatus` itself: these pin its serde form and methods.
describe("reviewStatus", () => {
  it("serializesAsSnakeCase", () => {
    for (const status of ReviewStatus.ReviewStatus.literals) {
      const json = JSON.stringify(Schema.encodeSync(ReviewStatus.ReviewStatus)(status));
      expect(json).toBe(`"${status}"`);
      expect(Schema.decodeUnknownSync(ReviewStatus.ReviewStatus)(JSON.parse(json))).toBe(status);
      expect(ReviewStatus.parse(ReviewStatus.asStr(status))).toEqual(Option.some(status));
    }
    expect(ReviewStatus.ReviewStatus.literals).toEqual([
      "pending",
      "running",
      "asks",
      "failed",
      "approved",
      "changes",
      "stale",
    ]);
    expect(() => Schema.decodeUnknownSync(ReviewStatus.ReviewStatus)("Pending")).toThrow();
    expect(ReviewStatus.parse("Pending")).toEqual(Option.none());
  });

  it("holdsUntilApproved", () => {
    expect(ReviewStatus.hold("approved")).toEqual(Option.none());
    expect(ReviewStatus.hold("pending")).toEqual(Option.some({ kind: "reviewing" }));
    expect(ReviewStatus.hold("running")).toEqual(Option.some({ kind: "reviewing" }));
    expect(ReviewStatus.hold("stale")).toEqual(Option.some({ kind: "reviewing" }));
    expect(ReviewStatus.hold("asks")).toEqual(Option.some({ kind: "review_asks" }));
    expect(ReviewStatus.hold("failed")).toEqual(Option.some({ kind: "review_failed" }));
    expect(ReviewStatus.hold("changes")).toEqual(Option.some({ kind: "review_changes" }));
  });

  it("waitsOnAHumanWhenItAsksOrFailed", () => {
    const waiting = ReviewStatus.ReviewStatus.literals.filter(ReviewStatus.waitsOnAHuman);
    expect(waiting).toEqual(["asks", "failed"]);
  });
});
