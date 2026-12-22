// The review gate over the queue's own step (`Pending`): every ordered pair of the gate's decisions
// for one PR, made in one step, commits the rows and events, and shows GitHub after the commit,
// what the second decision alone does. GitHub is shown nothing as the gate is asked: nothing of
// the first decision reaches it.
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import { type PrNumber, RepoName, Review, ReviewSettings } from "@mergeloop/core";
import { GitHub, PullRequest } from "@mergeloop/github";
import { Analytics, defaultSettings, Pending, Sandbox } from "@mergeloop/queue";
import * as Store from "@mergeloop/store";
import * as Effect from "effect/Effect";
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
const on = { ...ReviewSettings.DEFAULT_SETTINGS, enabled: true };

/** The head each kind of decision is made at, and a second of its kind. */
const HEADS: Record<string, readonly [string, string]> = {
  // Its changes are those of the approved head `a`: the approval is carried.
  carry: ["k1", "k2"],
  // Changes no review has seen: a review starts, and holds the PR.
  start: ["s1", "s2"],
  // Its review asked for changes, which the author resolved: approved.
  resolve: ["c", "c"],
  // Its own review asked for changes: it holds, with nothing written.
  held: ["h", "h"],
  // Its own review approved it: nothing written, a pass shown.
  approved: ["a", "a"],
};
const DIFFS = { "main..k1": "dA", "main..k2": "dA", "main..s1": "dS1", "main..s2": "dS2" };

const finding = Schema.decodeUnknownSync(Review.Judged)({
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
  sent_back: true,
  threaded: true,
  bar: 90,
});

const finished = (
  head: string,
  status: "approved" | "changes",
  diffId: Option.Option<string>,
  sentBack: boolean,
  at: number,
) =>
  Effect.gen(function* () {
    const store = yield* Store.ReviewStore;
    yield* store.startReview(pr(1), head, "main", diffId, Option.none(), at);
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
        findings: sentBack ? [finding] : [],
        asked: [],
      },
      at + 2,
    );
  });

/** PR 1's reviews: `a` approved, `h` asking for changes, `c` the latest, its changes resolved. */
const seed = Effect.gen(function* () {
  yield* finished("a", "approved", Option.some("dA"), false, NOW - 30_000);
  yield* finished("h", "changes", Option.none(), false, NOW - 20_000);
  yield* finished("c", "changes", Option.none(), true, NOW - 10_000);
});

const layer1 = {
  number: pr(1),
  viewerDidAuthor: false,
  details: { ...PullRequest.emptyPrDetails, latestOpinionatedReviews: [] },
} as unknown as PullRequest.PullRequest;

/** One step asking the gate of PR 1 at `heads` in turn, then committing; what it came to. */
const step = (heads: ReadonlyArray<string>) => {
  const written: Array<string> = [];
  let committed = false;
  const github = Layer.succeed(GitHub, {
    diffId: (_: RepoName, base: string, head: string) =>
      Effect.succeed(Option.fromNullishOr((DIFFS as Record<string, string>)[`${base}..${head}`])),
    commits: () => Effect.succeedNone,
    unresolvedThreads: () => Effect.succeed(0),
    approve: (_: RepoName, n: PrNumber, head: string) =>
      Effect.sync(() => written.push(`${committed ? "after" : "asked"}:approve ${n}@${head}`)),
    dismissReviewsMarked: (_: RepoName, n: PrNumber) =>
      Effect.sync(() => written.push(`${committed ? "after" : "asked"}:dismiss ${n}`)),
  } as unknown as GitHub["Service"]);
  return Effect.gen(function* () {
    yield* seed;
    const g = yield* reviewGate({
      repo: REPO,
      sandbox: true,
      settingsOf: () => Effect.succeed(on),
      now: Effect.succeed(NOW),
    });
    const p = new Pending("pairs", NOW);
    for (const h of heads) {
      yield* g.hold(defaultSettings(), false, [[pr(1), h, 0]], "main", p.gate, [layer1]);
    }
    // What GitHub is shown after the commit is told apart from what it was shown as asked.
    const commit = p.commit(Option.none());
    yield* Effect.sync(() => {
      committed = true;
    });
    yield* commit;
    const rows = (yield* (yield* Store.ReviewStore).reviewsOf(pr(1), 100)).map(
      (r) => `${r.headSha}:${r.status}:${Option.getOrElse(r.diffId, () => "-")}`,
    );
    const events = (yield* (yield* Store.RepoStore).events(Option.some(pr(1)), 100)).map(
      (e) => `${e.kind}:${e.message}`,
    );
    return { rows: rows.sort(), events: events.sort(), written };
  }).pipe(
    Effect.provide(
      Layer.mergeAll(Store.layer, Store.QueueStore.layer, Analytics.off, noJobs, github).pipe(
        Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })),
      ),
    ),
  );
};

const KINDS = Object.keys(HEADS);
const pairs = KINDS.flatMap((a) => KINDS.map((b) => ({ a, b })));

describe("one step's two decisions of the review gate for one PR", () => {
  it.effect.each(pairs)("commits only what the second of $a then $b does", ({ a, b }) =>
    Effect.gen(function* () {
      const first = (HEADS[a] as readonly [string, string])[0];
      const second = (HEADS[b] as readonly [string, string])[a === b ? 1 : 0];
      const both = yield* step([first, second]);
      const alone = yield* step([second]);
      expect(both.rows).toEqual(alone.rows);
      expect(both.events).toEqual(alone.events);
      expect(both.written).toEqual(alone.written);
      expect(both.written.filter((w) => w.startsWith("asked:"))).toEqual([]);
    }),
  );

  // A decision, another, then the first again: the step's last word is the first, and GitHub is
  // shown its pass, as of a step asked it once.
  it.effect("commitsADecisionTheStepCameBackToAsOfOneAsk", () =>
    Effect.gen(function* () {
      const [a] = HEADS.approved as readonly [string, string];
      const [s1] = HEADS.start as readonly [string, string];
      const back = yield* step([a, s1, a]);
      const once = yield* step([a]);
      expect(back).toEqual(once);
      expect(once.written).toEqual([`after:approve 1@${a}`]);
    }),
  );
});
