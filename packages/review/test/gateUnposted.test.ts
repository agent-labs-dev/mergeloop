// The hold of a review whose post was given up (`review_unposted`), over every review a PR can
// stand on, for a PR and for a stack's layer: the gate's (`Gate.ts`) names it; the one every view
// recomputes on read (`Lane.withReview`) shows the hold the tick saved, and recomputes by the
// status alone, as before, never deciding the post's kind itself.
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import {
  type Hold,
  Lane,
  type PrNumber,
  RepoName,
  Review,
  ReviewSettings,
  ReviewStatus,
} from "@mergeloop/core";
import { GitHub } from "@mergeloop/github";
import * as Store from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { reviewHold } from "../src/Gate.ts";

const REPO = Option.getOrThrow(RepoName.parse("o/r"));
const NOW = 1_800_000_000_000;
const pr = (n: number) => n as PrNumber;

/** GitHub with no thread open: nothing else is read of a head that has its review. */
const github = Layer.succeed(GitHub, {
  unresolvedThreads: () => Effect.succeed(0),
} as unknown as GitHub["Service"]);

const stores = Store.layer.pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })));

const ranOut = Schema.decodeUnknownSync(Review.RanOut)({
  limit: "turns",
  budget: {
    provider: "anthropic",
    model: "claude-x",
    effort: "high",
    depth: "standard",
    timeout_secs: 600,
    max_turns: 40,
  },
});

/** How a review ended, as the hold reads it. */
const ENDS = [
  ["approved", false, false],
  ["changes", false, false],
  ["asks", false, false],
  ["failed", false, false],
  ["failed", true, false],
  ["failed", false, true],
] as const;
/** Its post: owed, posted, dropped as its PR left the queue, or given up. */
const POSTS = ["owed", "posted", "dropped", "given_up"] as const;

type Cell = {
  readonly status: (typeof ENDS)[number][0];
  readonly refused: boolean;
  readonly ranOut: boolean;
  readonly post: (typeof POSTS)[number];
  readonly answered: boolean;
};

const CELLS: ReadonlyArray<Cell> = ENDS.flatMap(([status, refused, out]) =>
  POSTS.flatMap((post) =>
    [false, true].map((answered) => ({ status, refused, ranOut: out, post, answered })),
  ),
);

/** The hold the rule names for a cell: what the author's retry would do, else the status's. */
const expected = (c: Cell): Option.Option<Hold.Hold> => {
  if (c.status === "approved") return Option.none();
  const retryOwes =
    c.post === "given_up" && !c.answered && (c.status !== "failed" || c.refused || c.ranOut);
  if (retryOwes) return Option.some({ kind: "review_unposted" });
  return Option.some({
    kind:
      c.status === "changes"
        ? "review_changes"
        : c.status === "asks"
          ? "review_asks"
          : "review_failed",
  } as Hold.Hold);
};

/** PR `n`'s review at `head`, ended as `c` says, its post and answer as `c` says. */
const reviewOf = (n: number, head: string, c: Cell) =>
  Effect.gen(function* () {
    const store = yield* Store.ReviewStore;
    yield* store.startReview(pr(n), head, "main", Option.none(), Option.none(), NOW - 10_000);
    const claimed = Option.getOrThrow(yield* store.claimReview(600_000, NOW - 9_000));
    expect(
      yield* store.finishReview(
        claimed.id,
        claimed.claim,
        {
          status: c.status,
          error: c.status === "failed" ? Option.some("it failed") : Option.none(),
          refused: c.refused,
          ranOut: c.ranOut ? Option.some(ranOut) : Option.none(),
          summary: "s",
          findings: [],
          asked: [],
        },
        NOW - 8_000,
      ),
    ).toBe(true);
    const sql = yield* SqlClient.SqlClient;
    yield* sql.unsafe(
      "UPDATE reviews SET post_due = ?, post_ended = ?, answered_by = ? WHERE id = ?",
      [
        c.post === "owed" ? 1 : 0,
        c.post === "dropped" || c.post === "given_up" ? c.post : null,
        c.answered ? "mona" : null,
        claimed.id,
      ],
    );
  });

const APPROVED: Cell = {
  status: "approved",
  refused: false,
  ranOut: false,
  post: "posted",
  answered: false,
};

/** A saved entry the review held, as a view reads it before the tick: `reviewing`. */
const savedEntry = (stacked: boolean): Lane.Entry => ({
  number: pr(stacked ? 100 : 2),
  priority: false,
  state: {
    kind: "held",
    hold: stacked
      ? { kind: "layer", number: pr(1), hold: { kind: "reviewing" } }
      : { kind: "reviewing" },
  },
  summary: Lane.emptyPrSummary,
  layers: stacked ? [pr(1), pr(2)] : [],
  heads: [],
  recheck: Option.none(),
  gaveUp: Option.none(),
  labeled: [],
});

describe("a review whose post was given up, as the gate and every view hold it", () => {
  for (const stacked of [false, true])
    it.effect(
      `holds by what its author's retry would do, the gate and the recompute on read alike: ${stacked ? "a stack's layer" : "one PR"}`,
      () =>
        Effect.gen(function* () {
          for (const c of CELLS) {
            const cell = JSON.stringify(c);
            yield* Effect.gen(function* () {
              if (stacked) yield* reviewOf(1, "h1", APPROVED);
              yield* reviewOf(2, "h2", c);
              const store = yield* Store.ReviewStore;
              const latest = new Map<number, Store.ReviewRecord>();
              for (const n of [1, 2])
                for (const r of Option.toArray(yield* store.latestReview(pr(n)))) latest.set(n, r);
              const want = Option.map(
                expected(c),
                (h): Hold.Hold => (stacked ? { kind: "layer", number: pr(2), hold: h } : h),
              );
              const gate = yield* reviewHold({
                repo: REPO,
                trunk: "main",
                review: { ...ReviewSettings.DEFAULT_SETTINGS, enabled: true },
                stacked,
                heads: stacked
                  ? [
                      [pr(1), "h1", 0],
                      [pr(2), "h2", 0],
                    ]
                  : [[pr(2), "h2", 0]],
                now: NOW,
                step: { decide: () => true, record: () => {}, writeRows: () => {} },
              });
              expect(gate.hold, cell).toEqual(want);
              const status = (n: number) =>
                Option.fromNullishOr(latest.get(n)).pipe(Option.map((r) => r.status));
              const layered = (h: Hold.Hold): Hold.Hold =>
                stacked ? { kind: "layer", number: pr(2), hold: h } : h;
              // The hold the tick saved: the view shows it, post-specific kind and all.
              for (const hold of Option.toArray(want)) {
                const saved = { ...savedEntry(stacked), state: { kind: "held", hold } as const };
                expect(Lane.withReview(saved, status).state, cell).toEqual(saved.state);
              }
              // From a saved hold of the review's that names no post: by the status alone, as the
              // view did before, never as a post given up.
              const saved = savedEntry(stacked);
              const byStatus = Option.map(ReviewStatus.hold(c.status), layered);
              expect(Lane.withReview(saved, status).state, cell).toEqual(
                Option.match(byStatus, {
                  onNone: () => saved.state,
                  onSome: (hold) => ({ kind: "held", hold }),
                }),
              );
            }).pipe(Effect.provide(Layer.fresh(stores)));
          }
        }).pipe(Effect.provide(github)),
    );
});

describe("a head the PR came back to, whose review's post was given up", () => {
  it.effect("holds it as that, from the head's own review, though a later head's is newer", () =>
    Effect.gen(function* () {
      const given: Cell = {
        status: "changes",
        refused: false,
        ranOut: false,
        post: "given_up",
        answered: false,
      };
      yield* reviewOf(2, "h2", given);
      yield* reviewOf(2, "h3", APPROVED);
      const gate = yield* reviewHold({
        repo: REPO,
        trunk: "main",
        review: { ...ReviewSettings.DEFAULT_SETTINGS, enabled: true },
        stacked: false,
        heads: [[pr(2), "h2", 0]],
        now: NOW,
        step: { decide: () => true, record: () => {}, writeRows: () => {} },
      });
      expect(gate.hold).toEqual(Option.some({ kind: "review_unposted" }));
    }).pipe(Effect.provide(Layer.mergeAll(stores, github))),
  );
});
