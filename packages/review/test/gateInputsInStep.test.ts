// Generated: a decision of the gate stands in a step only while everything it read is the same.
// For each input a decision reads (the unresolved threads the PR read shows, the threads GitHub
// says are open now, the diff id of the head, the head of the layer below, the commits on top of
// an approved head, the store's reviews), for each setting it is asked with (the review on or
// off, resolved threads required or not, a deployment that can run it or not: every way the gate
// answers) and for the stack's own shape, the step asks twice, the input changed between the asks,
// in each direction it can change. The rows and events it commits, and what GitHub is shown after the
// commit, are those of a fresh step asked once with the second inputs: nothing of the first
// decision survives. Over the real gate and the queue's own step (`Pending`), on SQLite.
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import { type PrNumber, RepoName, Review, ReviewSettings } from "@mergeloop/core";
import { GitHub, PullRequest } from "@mergeloop/github";
import { Analytics, defaultSettings, Pending, Sandbox } from "@mergeloop/queue";
import * as Store from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { reviewGate } from "../src/index.ts";

/** No job starts in these steps; a run that ends asks none to stop. */
const noJobs = Layer.succeed(
  Sandbox,
  Sandbox.of({
    start: () => Effect.die("no job starts here"),
    cancel: () => Effect.void,
    ending: () => Effect.void,
  }),
);

const REPO = Option.getOrThrow(RepoName.parse("o/r"));
const NOW = 1_800_000_000_000;
const pr = (n: number) => n as PrNumber;

/** What GitHub answers the gate's reads with, at one ask. */
interface World {
  readonly open: number;
  readonly diffIds: Readonly<Record<string, string>>;
  readonly commits: Readonly<Record<string, ReadonlyArray<string>>>;
}

/** One ask: its layers (PR, head, unresolved threads), bottom first, and GitHub then. */
interface Ask {
  readonly heads: ReadonlyArray<readonly [number, string, number]>;
  readonly world: World;
  readonly requireResolved?: boolean;
  /** The review off; on unless said. */
  readonly enabled?: boolean;
  /** A deployment that cannot run the review; one that can unless said. */
  readonly noSandbox?: boolean;
  /** What changes in the store before this ask. */
  readonly before?: Effect.Effect<void, Store.StoreError, Store.ReviewStore>;
}

const finding = (sentBack: boolean) =>
  Schema.decodeUnknownSync(Review.Judged)({
    id: "f1",
    kind: "security",
    title: "t",
    file: "a.rs",
    line: 3,
    confidence: 60,
    lean: "fine",
    finding: "f",
    unsure: "u",
    checked: ["c"],
    would_clear: "w",
    suggestion: "s",
    evidence: { command: "cargo test", failed: true },
    asked: false,
    sent_back: sentBack,
    threaded: true,
    bar: 90,
  });

const finished = (
  n: number,
  head: string,
  status: "approved" | "changes",
  diffId: Option.Option<string>,
  sentBack: boolean,
  at: number,
) =>
  Effect.gen(function* () {
    const store = yield* Store.ReviewStore;
    yield* store.startReview(pr(n), head, "main", diffId, Option.none(), at);
    const c = Option.getOrThrow(yield* store.claimReview(600_000, at + 1));
    yield* store.finishReview(
      c.id,
      c.claim,
      {
        status,
        error: Option.none(),
        refused: false,
        ranOut: Option.none(),
        summary: "s",
        findings: sentBack ? [finding(true)] : [],
        asked: [],
      },
      at + 2,
    );
  });

/**
 * PR 1: a review that asked for changes at `c`, its finding resolved by the author; approved at
 * `a` (diff `dA`), and at its heads `h1` and `g1` as a stack's lower layer. PR 2: approved at `h0`
 * (diff `d2`). PR 3: approved at `a3` (diff `d3`), its newest finished review.
 */
const seed = Effect.gen(function* () {
  yield* finished(1, "a", "approved", Option.some("dA"), false, NOW - 60_000);
  yield* finished(1, "h1", "approved", Option.none(), false, NOW - 50_000);
  yield* finished(1, "g1", "approved", Option.none(), false, NOW - 40_000);
  yield* finished(2, "h0", "approved", Option.some("d2"), false, NOW - 30_000);
  yield* finished(3, "a3", "approved", Option.some("d3"), false, NOW - 20_000);
  yield* finished(1, "c", "changes", Option.none(), true, NOW - 10_000);
});

const layer = (n: number) =>
  ({
    number: pr(n),
    viewerDidAuthor: false,
    details: { ...PullRequest.emptyPrDetails, latestOpinionatedReviews: [] },
  }) as unknown as PullRequest.PullRequest;

/** One step asking each of `asks` in turn, then committing: what it came to. */
const step = (asks: ReadonlyArray<Ask>) => {
  const written: Array<string> = [];
  let world: World = asks[0]?.world ?? { open: 0, diffIds: {}, commits: {} };
  const github = Layer.succeed(GitHub, {
    diffId: (_: RepoName, base: string, head: string) =>
      Effect.sync(() => Option.fromNullishOr(world.diffIds[`${base}..${head}`])),
    commits: (_: RepoName, base: string, head: string) =>
      Effect.sync(() => Option.fromNullishOr(world.commits[`${base}..${head}`])),
    unresolvedThreads: () => Effect.sync(() => world.open),
    approve: (_: RepoName, n: PrNumber, head: string) =>
      Effect.sync(() => void written.push(`approve ${n}@${head}`)),
    dismissReviewsMarked: (_: RepoName, n: PrNumber) =>
      Effect.sync(() => void written.push(`dismiss ${n}`)),
  } as unknown as GitHub["Service"]);
  return Effect.gen(function* () {
    yield* seed;
    const p = new Pending("inputs", NOW);
    for (const ask of asks) {
      world = ask.world;
      if (ask.before !== undefined) yield* ask.before;
      const g = yield* reviewGate({
        repo: REPO,
        sandbox: ask.noSandbox !== true,
        settingsOf: () =>
          Effect.succeed({
            ...ReviewSettings.DEFAULT_SETTINGS,
            enabled: ask.enabled ?? true,
            require_resolved: ask.requireResolved ?? false,
          }),
        now: Effect.succeed(NOW),
      });
      const asked = g.hold(
        defaultSettings(),
        ask.heads.length > 1,
        ask.heads.map(([n, h, u]) => [pr(n), h, u] as const),
        "main",
        p.gate,
        ask.heads.map(([n]) => layer(n)),
      );
      // A deployment that cannot run it refuses the unit, which the queue ejects.
      yield* Effect.catchTag(asked, "NotPorted", () => Effect.void);
    }
    yield* p.commit(Option.none());
    const rows: Array<string> = [];
    for (const n of [1, 2, 3]) {
      for (const r of yield* (yield* Store.ReviewStore).reviewsOf(pr(n), 100)) {
        rows.push(`${n}:${r.headSha}:${r.status}:${Option.getOrElse(r.diffId, () => "-")}`);
      }
    }
    const events = (yield* (yield* Store.RepoStore).events(Option.none(), 100)).map(
      (e) => `${e.pr}:${e.kind}`,
    );
    return { rows: rows.sort(), events: events.sort(), written: written.sort() };
  }).pipe(
    Effect.provide(
      Layer.mergeAll(Store.layer, Store.QueueStore.layer, Analytics.off, noJobs, github).pipe(
        Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })),
      ),
    ),
  );
};

const quiet: World = { open: 0, diffIds: {}, commits: {} };

/** Each input, the two values it takes, as two asks that differ only in it. */
const INPUTS: Record<string, readonly [Ask, Ask]> = {
  // The PR read shows a thread unresolved, or none: the resolved review approves, or holds.
  unresolvedThreads: [
    { heads: [[1, "c", 0]], world: quiet },
    { heads: [[1, "c", 1]], world: quiet },
  ],
  // GitHub says a thread is open now, or none.
  openNow: [
    { heads: [[1, "c", 0]], world: quiet },
    { heads: [[1, "c", 0]], world: { ...quiet, open: 1 } },
  ],
  // The head's changes are those of the approved head, or others: carried, or reviewed.
  diffId: [
    { heads: [[1, "k", 0]], world: { ...quiet, diffIds: { "main..k": "dA" } } },
    { heads: [[1, "k", 0]], world: { ...quiet, diffIds: { "main..k": "dX" } } },
  ],
  // The layer below at another head: the upper layer's changes start elsewhere.
  layerBelow: [
    {
      heads: [
        [1, "h1", 0],
        [2, "h2", 0],
      ],
      world: { ...quiet, diffIds: { "h1..h2": "d2", "g1..h2": "dX" } },
    },
    {
      heads: [
        [1, "g1", 0],
        [2, "h2", 0],
      ],
      world: { ...quiet, diffIds: { "h1..h2": "d2", "g1..h2": "dX" } },
    },
  ],
  // The approved head's commits are under the head's, or not: reviewed from there, or whole.
  commits: [
    {
      heads: [[3, "x", 0]],
      world: { ...quiet, commits: { "main..a3": ["c1", "a3"], "main..x": ["c1", "a3", "c3"] } },
    },
    {
      heads: [[3, "x", 0]],
      world: { ...quiet, commits: { "main..a3": ["c1", "a3"], "main..x": ["c9", "c3"] } },
    },
  ],
  // The review on, then off: a resolved review approves, or nothing is decided at all.
  reviewOff: [
    { heads: [[1, "c", 0]], world: quiet },
    { heads: [[1, "c", 0]], world: quiet, enabled: false },
  ],
  // Resolved threads asked for, or not: an approved head with a thread open holds, or passes.
  requireResolved: [
    { heads: [[1, "h1", 1]], world: quiet },
    { heads: [[1, "h1", 1]], world: quiet, requireResolved: true },
  ],
  // A deployment that runs the review, then one that cannot: the unit is refused.
  noSandbox: [
    { heads: [[1, "c", 0]], world: quiet },
    { heads: [[1, "c", 0]], world: quiet, noSandbox: true },
  ],
  // A newer review of PR 3, of another head, asked for changes: its approval is no longer the
  // newest finished, and nothing carries.
  earlierReview: [
    { heads: [[3, "x", 0]], world: { ...quiet, diffIds: { "main..x": "d3" } } },
    {
      heads: [[3, "x", 0]],
      world: { ...quiet, diffIds: { "main..x": "d3" } },
      before: finished(3, "y", "changes", Option.some("dy"), false, NOW - 5_000),
    },
  ],
  // The unit's shape: a stack of two, then its lower layer alone.
  stackShape: [
    {
      heads: [
        [1, "h1", 0],
        [2, "h2", 0],
      ],
      world: { ...quiet, diffIds: { "h1..h2": "d2" } },
    },
    { heads: [[1, "h1", 0]], world: { ...quiet, diffIds: { "h1..h2": "d2" } } },
  ],
};

/** Why an input changes in one direction only. */
const ONE_WAY: Record<string, string> = {
  earlierReview: "a review the store kept is never taken back",
};

const cases = Object.keys(INPUTS).flatMap((input) =>
  (["forth", "back"] as const)
    .filter((way) => way === "forth" || ONE_WAY[input] === undefined)
    .map((way) => ({ input, way })),
);

describe("a gate's decision within one step, its inputs changed between two asks", () => {
  it.effect.each(cases)(
    "commits only what the second ask alone does: $input, $way",
    ({ input, way }) =>
      Effect.gen(function* () {
        const [one, two] = INPUTS[input] as readonly [Ask, Ask];
        const [first, second] = way === "forth" ? [one, two] : [two, one];
        // A stack that loses a layer within a step is refused, loudly: the layer's decision would
        // stand with nothing to replace it. One that gains a layer holds.
        if (input === "stackShape" && way === "forth") {
          const refused = yield* Effect.exit(step([first, second]));
          expect(Exit.isFailure(refused)).toBe(true);
          return;
        }
        const both = yield* step([first, second]);
        const alone = yield* step([second]);
        // The two asks decide differently, or the case shows nothing.
        const firstAlone = yield* step([first]);
        expect(firstAlone).not.toEqual(alone);
        expect(both).toEqual(alone);
      }),
  );
});
