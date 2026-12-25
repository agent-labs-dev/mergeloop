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

// A review is of a PR on the branch it merges into: one made for another does not answer for it.
describe("a review's branch", () => {
  const RETARGETED = { reviewed_for: "main", trunk: "release" } as const;

  it("answers for its own branch, and one from before the branch was kept for any", () => {
    expect(ReviewStatus.answersFor({ trunk: Option.some("release") }, "release")).toBe(true);
    expect(ReviewStatus.answersFor({ trunk: Option.some("main") }, "release")).toBe(false);
    expect(ReviewStatus.answersFor({ trunk: Option.none() }, "release")).toBe(true);
  });

  it("stands as made for another branch unless stale, its own or from before as its status", () => {
    for (const status of ReviewStatus.ReviewStatus.literals) {
      const other = ReviewStatus.onBranch({ status, trunk: Option.some("main") }, "release");
      expect(other, status).toEqual(
        status === "stale"
          ? ReviewStatus.standing(status)
          : { ...ReviewStatus.standing(status), retargeted: RETARGETED },
      );
      for (const trunk of [Option.some("release"), Option.none<string>()])
        expect(ReviewStatus.onBranch({ status, trunk }, "release"), status).toEqual(
          ReviewStatus.standing(status),
        );
    }
  });

  it("holds as made for another branch, whatever its post or status", () => {
    for (const status of ["changes", "asks", "approved"] as const)
      expect(
        ReviewStatus.holdOf({
          ...ReviewStatus.standing(status),
          postEnded: "given_up",
          retargeted: RETARGETED,
        }),
        status,
      ).toEqual(Option.some({ kind: "review_retargeted", ...RETARGETED }));
  });
});
