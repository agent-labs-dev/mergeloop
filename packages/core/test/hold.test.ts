import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Hold from "../src/hold.ts";
import * as Lane from "../src/lane.ts";
import type { PrNumber } from "../src/pr.ts";
import * as ReviewStatus from "../src/reviewStatus.ts";

const toJson = (hold: Hold.Hold): string => JSON.stringify(Schema.encodeSync(Hold.Hold)(hold));
const fromJson = (json: string): Hold.Hold => Schema.decodeUnknownSync(Hold.Hold)(JSON.parse(json));

describe("hold", () => {
  it("anotherQueueSaysWhichPrAndWhere", () => {
    const hold: Hold.Hold = { kind: "other_queue", trunk: "release", number: 1 };
    expect(Hold.display(hold)).toBe(
      "#1 is in `release`'s queue: it waits there, and keeps its place here until that queue lets it go",
    );
    expect(Hold.ofReview(hold) || Hold.ofPrep(hold)).toBe(false);
  });

  it("aLayerSaysWhichAndWhy", () => {
    const hold: Hold.Hold = { kind: "layer", number: 7, hold: { kind: "draft" } };
    expect(Hold.display(hold)).toBe("#7 is not ready: the PR is a draft");
    expect(Hold.innermost(hold)).toEqual({ kind: "draft" });
    expect(Hold.layer(hold)).toEqual(Option.some(7));
  });

  it("prepChecksNamesTheChecksItWaitsFor", () => {
    const hold: Hold.Hold = { kind: "prep_checks", waiting: ["check", "sift"] };
    expect(Hold.display(hold)).toBe("its checks are running: check, sift");
    expect(Hold.ofPrep(hold)).toBe(true);
    expect(Hold.ofReview(hold)).toBe(false);
    const unnamed: Hold.Hold = { kind: "prep_checks", waiting: [] };
    expect(Hold.display(unnamed)).toBe("its checks are running");
    // A hold saved before the checks were named still reads.
    const legacy = fromJson(`{"kind":"prep_checks"}`);
    expect(legacy).toEqual(unnamed);
  });

  it("noQueueNamesTheQueues", () => {
    const hold: Hold.Hold = { kind: "no_queue", base: "next", queues: ["main", "release"] };
    expect(Hold.display(hold)).toBe(
      "targets `next`, which has no queue (queues: `main`, `release`; `branches` in the config file adds one)",
    );
  });

  // Not in the Rust suite: the JSON is serde's internally tagged form, which stored rows hold.
  it("roundTripsSerdeJson", () => {
    const cases: ReadonlyArray<[Hold.Hold, string]> = [
      [{ kind: "draft" }, `{"kind":"draft"}`],
      [{ kind: "review_required" }, `{"kind":"review_required"}`],
      [{ kind: "changes_requested" }, `{"kind":"changes_requested"}`],
      [{ kind: "workflow_approval" }, `{"kind":"workflow_approval"}`],
      [{ kind: "fork_edits_off", trunk: "main" }, `{"kind":"fork_edits_off","trunk":"main"}`],
      [
        { kind: "no_queue", base: "next", queues: ["main"] },
        `{"kind":"no_queue","base":"next","queues":["main"]}`,
      ],
      [{ kind: "no_subscription" }, `{"kind":"no_subscription"}`],
      [{ kind: "fair_use_limit" }, `{"kind":"fair_use_limit"}`],
      [{ kind: "prep_rebasing" }, `{"kind":"prep_rebasing"}`],
      [{ kind: "prep_checks", waiting: [] }, `{"kind":"prep_checks","waiting":[]}`],
      [{ kind: "prep_checks", waiting: ["a"] }, `{"kind":"prep_checks","waiting":["a"]}`],
      [{ kind: "prep_fixing" }, `{"kind":"prep_fixing"}`],
      [
        { kind: "agent_unavailable", reason: "no credit" },
        `{"kind":"agent_unavailable","reason":"no credit"}`,
      ],
      [{ kind: "reviewing" }, `{"kind":"reviewing"}`],
      [{ kind: "review_asks" }, `{"kind":"review_asks"}`],
      [{ kind: "review_failed" }, `{"kind":"review_failed"}`],
      [
        { kind: "other_queue", trunk: "release", number: 1 },
        `{"kind":"other_queue","trunk":"release","number":1}`,
      ],
      [
        { kind: "other_queue", trunk: "release", number: 1, over: { kind: "draft" } },
        `{"kind":"other_queue","trunk":"release","number":1,"over":{"kind":"draft"}}`,
      ],
      [{ kind: "review_changes" }, `{"kind":"review_changes"}`],
      [{ kind: "unresolved_threads", count: 2 }, `{"kind":"unresolved_threads","count":2}`],
      [
        {
          kind: "layer",
          number: 7,
          hold: { kind: "layer", number: 8, hold: { kind: "prep_checks", waiting: ["ci"] } },
        },
        `{"kind":"layer","number":7,"hold":{"kind":"layer","number":8,"hold":{"kind":"prep_checks","waiting":["ci"]}}}`,
      ],
    ];
    for (const [hold, json] of cases) {
      expect(toJson(hold)).toBe(json);
      expect(fromJson(json)).toEqual(hold);
    }
  });

  // Not in the Rust suite: what else serde accepts, and what it refuses.
  it("decodesWhatSerdeAccepts", () => {
    // The tag need not come first, and unknown fields are ignored.
    expect(fromJson(`{"number":3,"hold":{"kind":"draft","x":1},"kind":"layer"}`)).toEqual({
      kind: "layer",
      number: 3,
      hold: { kind: "draft" },
    });
    expect(toJson(fromJson(`{"kind":"draft","x":1}`))).toBe(`{"kind":"draft"}`);
    // `default` covers a missing key, not a null.
    expect(() => fromJson(`{"kind":"prep_checks","waiting":null}`)).toThrow();
    expect(() => fromJson(`{"kind":"Draft"}`)).toThrow();
    expect(() => fromJson(`{"kind":"fork_edits_off"}`)).toThrow();
    // `count` is a `u32`, `number` a `u64`.
    expect(() => fromJson(`{"kind":"unresolved_threads","count":-1}`)).toThrow();
    expect(() => fromJson(`{"kind":"unresolved_threads","count":4294967296}`)).toThrow();
    expect(() => fromJson(`{"kind":"unresolved_threads","count":1.5}`)).toThrow();
    expect(() => fromJson(`{"kind":"layer","number":-1,"hold":{"kind":"draft"}}`)).toThrow();
  });

  // Not in the Rust suite: the remaining methods and `Display` arms.
  it("classifiesThroughLayers", () => {
    const deep: Hold.Hold = {
      kind: "layer",
      number: 1,
      hold: { kind: "layer", number: 2, hold: { kind: "unresolved_threads", count: 1 } },
    };
    expect(Hold.innermost(deep)).toEqual({ kind: "unresolved_threads", count: 1 });
    expect(Hold.ofReview(deep)).toBe(true);
    expect(Hold.ofPrep(deep)).toBe(false);
    // `layer` names the outermost layer only.
    expect(Hold.layer(deep)).toEqual(Option.some(1));
    expect(Hold.layer({ kind: "draft" })).toEqual(Option.none());
    expect(Hold.ofPrep({ kind: "layer", number: 1, hold: { kind: "prep_fixing" } })).toBe(true);
    expect(Hold.ofReview({ kind: "agent_unavailable", reason: "x" })).toBe(false);
    expect(Hold.display(deep)).toBe(
      "#1 is not ready: #2 is not ready: 1 review comment is unresolved: resolve it to go on",
    );
    expect(Hold.display({ kind: "unresolved_threads", count: 0 })).toBe(
      "0 review comments are unresolved: resolve them to go on",
    );
    expect(Hold.display({ kind: "no_queue", base: "next", queues: [] })).toBe(
      "targets `next`, which has no queue (queues: ; `branches` in the config file adds one)",
    );
  });

  // Not in the Rust suite: `of_reviews`.
  it("ofReviewsHoldsForTheFirstLayerItsReviewDoesNotLetOn", () => {
    const layers = (
      [
        [1, "approved"],
        [2, "changes"],
        [3, "asks"],
      ] as const
    ).map(([n, status]) => [n, ReviewStatus.standing(status)] as const);
    expect(Hold.ofReviews(true, layers)).toEqual(
      Option.some({ kind: "layer", number: 2, hold: { kind: "review_changes" } }),
    );
    expect(Hold.ofReviews(false, layers)).toEqual(Option.some({ kind: "review_changes" }));
    expect(Hold.ofReviews(true, [[1, ReviewStatus.standing("approved")]])).toEqual(Option.none());
    expect(Hold.ofReviews(false, [])).toEqual(Option.none());
  });
});

describe("a review whose post was given up", () => {
  it("is a review's hold of one kind, said as the post could not be made, kept as the queue keeps one", () => {
    const hold: Hold.Hold = { kind: "review_unposted" };
    expect(Hold.ofReview(hold)).toBe(true);
    expect(Hold.ofPrep(hold)).toBe(false);
    expect(Hold.display(hold)).toBe(
      "MergeLoop's review of this PR's head could not be posted in full: its author can post it again with `retry_agent_review`, or push, and it is reviewed again",
    );
    expect(Schema.decodeUnknownSync(Hold.Hold)(Schema.encodeSync(Hold.Hold)(hold))).toEqual(hold);
    expect(Schema.encodeSync(Hold.Hold)(hold)).toEqual({ kind: "review_unposted" });
    expect(Lane.stage({ kind: "held", hold })).toEqual(Option.some("review"));
  });
});

describe("a review made for another branch", () => {
  it("is a review's hold, said as made for that branch with what has it reviewed for this one, kept as the queue keeps one", () => {
    const hold: Hold.Hold = { kind: "review_retargeted", reviewed_for: "main", trunk: "release" };
    expect(Hold.ofReview(hold)).toBe(true);
    expect(Hold.ofReview({ kind: "layer", number: 3 as PrNumber, hold })).toBe(true);
    expect(Hold.ofPrep(hold)).toBe(false);
    expect(Hold.display(hold)).toBe(
      "its review was for `main`, not `release`: push a new commit to have it reviewed for `release`",
    );
    expect(Schema.encodeSync(Hold.Hold)(hold)).toEqual({
      kind: "review_retargeted",
      reviewed_for: "main",
      trunk: "release",
    });
    expect(Schema.decodeUnknownSync(Hold.Hold)(Schema.encodeSync(Hold.Hold)(hold))).toEqual(hold);
    // Each branch is named: a hold without either is none.
    for (const part of [{ reviewed_for: "main" }, { trunk: "release" }])
      expect(() =>
        Schema.decodeUnknownSync(Hold.Hold)({ kind: "review_retargeted", ...part }),
      ).toThrow();
    expect(Lane.stage({ kind: "held", hold })).toEqual(Option.some("review"));
  });
});
