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
        trunk: Option.none(),
        findings: r.findings,
        asked: r.asked,
        answeredBy: Option.fromNullishOr(r.answered_by),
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
  const brief: Brief = {
    status: "changes",
    trunk: Option.none(),
    findings: [],
    asked: [],
    answeredBy: Option.none(),
  };
  const view = (hold: unknown) =>
    laneView(
      "o/r",
      "main",
      decodeLane({
        entries: [{ number: 7, priority: false, state: { Held: hold } }],
        merging: null,
      }),
      { kinds: () => Effect.succeed([]), review: () => Option.some(brief) },
    );

  it.effect(
    "shows the hold the tick saved, its line the comment's; a status hold, by the status",
    () =>
      Effect.gen(function* () {
        const saved = (yield* view({ kind: "review_unposted" })).entries[0];
        expect(saved?.hold).toEqual({
          reason: "review_unposted",
          layer: null,
          message:
            "MergeLoop's review of this PR's head could not be posted in full: its author can post it again with `retry_agent_review`, or push, and it is reviewed again",
        });
        expect(saved?.detail).toBe(saved?.hold?.message);
        expect((yield* view({ kind: "reviewing" })).entries[0]?.hold?.reason).toBe(
          "review_changes",
        );
      }),
  );
});

describe("a review made for another branch, in the lane's view", () => {
  const brief: Brief = {
    status: "approved",
    trunk: Option.none(),
    findings: [],
    asked: [],
    answeredBy: Option.none(),
  };

  it.effect("shows the hold the tick saved, not the status of the review made for the other", () =>
    Effect.gen(function* () {
      const v = yield* laneView(
        "o/r",
        "release",
        decodeLane({
          entries: [
            {
              number: 7,
              priority: false,
              state: {
                Held: { kind: "review_retargeted", reviewed_for: "main", trunk: "release" },
              },
            },
          ],
          merging: null,
        }),
        { kinds: () => Effect.succeed([]), review: () => Option.some(brief) },
      );
      expect(v.entries[0]?.hold).toEqual({
        reason: "review_retargeted",
        layer: null,
        message:
          "its review was for `main`, not `release`: push a new commit to have it reviewed for `release`",
      });
    }),
  );
});

describe("a review made for another branch than the lane's, in its view", () => {
  const brief = (status: ReviewStatus.ReviewStatus, trunk: string): Brief => ({
    status,
    trunk: Option.some(trunk),
    findings: [],
    asked: [],
    answeredBy: Option.none(),
  });
  const LINE =
    "its review was for `main`, not `release`: push a new commit to have it reviewed for `release`";
  const view = (state: unknown, layers: ReadonlyArray<number>, reviews: Record<number, Brief>) =>
    laneView(
      "o/r",
      "release",
      decodeLane({
        entries: [{ number: 10, priority: false, state, ...(layers.length > 0 ? { layers } : {}) }],
        merging: null,
      }),
      { kinds: () => Effect.succeed([]), review: (n) => Option.fromNullishOr(reviews[n]) },
    );

  it.effect("shows a stack's layer held as that once the layer below approved", () =>
    Effect.gen(function* () {
      for (const status of ["changes", "asks", "failed"] as const) {
        const v = yield* view(
          { Held: { kind: "layer", number: 1, hold: { kind: "reviewing" } } },
          [1, 2],
          { 1: brief("approved", "release"), 2: brief(status, "main") },
        );
        expect(v.entries[0]?.hold, status).toEqual({
          reason: "review_retargeted",
          layer: 2,
          message: `#2 is not ready: ${LINE}`,
        });
      }
    }),
  );

  it.effect("shows a PR held as that", () =>
    Effect.gen(function* () {
      const v = yield* view({ Held: { kind: "reviewing" } }, [], { 10: brief("changes", "main") });
      expect(v.entries[0]?.hold).toEqual({
        reason: "review_retargeted",
        layer: null,
        message: LINE,
      });
    }),
  );
});
