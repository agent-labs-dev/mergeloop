// The lane views against the Rust's: `fixtures/lanes/cases.jsonl` holds saved lanes as the Rust
// saves them, with the events and reviews a view reads; `rust-lanes.jsonl` holds what
// `rust-lanes.rs` (the Rust's `lanes` handler and the views it builds, copied) answers for each.
import { readFileSync } from "node:fs";
import { describe, it } from "@effect/vitest";
import { Lane, ReviewStatus } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { expect } from "vitest";
import { type Brief, laneView } from "../src/laneViews.ts";

interface Case {
  readonly lanes: ReadonlyArray<{
    readonly repo: string;
    readonly trunk: string;
    readonly lane: unknown;
  }>;
  readonly steps: Record<string, ReadonlyArray<string>>;
  readonly reviews: ReadonlyArray<{
    readonly repo: string;
    readonly pr: number;
    readonly status: string;
    readonly findings: ReadonlyArray<{ readonly asked: boolean; readonly sent_back: boolean }>;
    readonly asked: ReadonlyArray<string>;
    readonly answered_by: string | null;
  }>;
}

const lines = (name: string) =>
  readFileSync(new URL(`fixtures/lanes/${name}`, import.meta.url), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as unknown);
const cases = lines("cases.jsonl") as ReadonlyArray<Case>;
const rust = lines("rust-lanes.jsonl");
const decodeLane = Schema.decodeUnknownSync(Lane.Lane);
const decodeStatus = Schema.decodeUnknownSync(ReviewStatus.ReviewStatus);

const views = (c: Case) =>
  Effect.forEach(c.lanes, ({ repo, trunk, lane }) => {
    const reviews = new Map<number, Brief>();
    for (const r of c.reviews) {
      if (r.repo !== repo) continue;
      reviews.set(r.pr, {
        status: decodeStatus(r.status),
        findings: r.findings,
        asked: r.asked,
        answeredBy: Option.fromNullishOr(r.answered_by),
        // The Rust keeps no post's end, so none was given up.
        refused: false,
        ranOut: Option.none(),
      });
    }
    return laneView(repo, trunk, decodeLane(lane), {
      kinds: (top) => Effect.succeed(c.steps[`${repo}#${top}`] ?? []),
      review: (pr) => Option.fromNullishOr(reviews.get(pr)),
    });
  });

describe("the lane views", () => {
  it("are read from the saved lanes as the Rust reads them, case by case", () => {
    expect(cases.length).toBe(rust.length);
    cases.forEach((c, i) => {
      expect({ case: i, views: Effect.runSync(views(c)) }).toEqual({ case: i, views: rust[i] });
    });
  });

  it("read the events only of an active entry not merging, at its top", () => {
    const asked: Array<number> = [];
    for (const c of cases) {
      for (const { repo, trunk, lane } of c.lanes) {
        Effect.runSync(
          laneView(repo, trunk, decodeLane(lane), {
            kinds: (top) =>
              Effect.sync(() => {
                asked.push(top);
                return [];
              }),
            review: () => Option.none(),
          }),
        );
      }
    }
    const expected = cases.flatMap((c) =>
      c.lanes.flatMap(({ lane }) => {
        const l = decodeLane(lane);
        const merging = Option.map(l.merging, (m) => m.number);
        return l.entries
          .filter((e) => e.state.kind === "active" && !Option.contains(merging, e.number))
          .map((e) => e.layers.at(-1) ?? e.number);
      }),
    );
    expect(asked.sort()).toEqual(expected.sort());
  });
});

describe("a review whose post was given up, in the lane's view", () => {
  it.effect("shows the hold the gate holds it for, its line the comment's", () =>
    Effect.gen(function* () {
      const lane = decodeLane({
        entries: [{ number: 7, priority: false, state: { Held: { kind: "reviewing" } } }],
        merging: null,
      });
      const review: Brief = {
        status: "changes",
        postEnded: "given_up",
        answeredBy: Option.none(),
        refused: false,
        ranOut: Option.none(),
        findings: [],
        asked: [],
      };
      const view = yield* laneView("o/r", "main", lane, {
        kinds: () => Effect.succeed([]),
        review: () => Option.some(review),
      });
      expect(view.entries[0]?.hold).toEqual({
        reason: "review_unposted",
        layer: null,
        message:
          "MergeLoop's review of this PR's head could not be posted in full: its author can post it again with `retry_agent_review`, or push, and it is reviewed again",
      });
      expect(view.entries[0]?.detail).toBe(view.entries[0]?.hold?.message);
      // A person answered it: the review's own hold.
      const answered = yield* laneView("o/r", "main", lane, {
        kinds: () => Effect.succeed([]),
        review: () => Option.some({ ...review, answeredBy: Option.some("mona") }),
      });
      expect(answered.entries[0]?.hold?.reason).toBe("review_changes");
    }),
  );
});
