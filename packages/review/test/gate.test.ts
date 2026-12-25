// The review gate's decision (`Gate.ts`), against the Rust's `review_hold`, `unreviewed` and
// `approved_within` (`crates/mergepatrol/src/queue.rs`): over a real `ReviewStore` on SQLite and a
// GitHub that answers what each case sets.
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import { type PrNumber, RepoName, Review, ReviewSettings } from "@mergeloop/core";
import { GitHub, GitHubFailed, GitHubRateLimited } from "@mergeloop/github";
import * as Store from "@mergeloop/store";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { reviewHold } from "../src/Gate.ts";

const REPO = Option.getOrThrow(RepoName.parse("o/r"));
const NOW = 1_800_000_000_000;
const pr = (n: number) => n as PrNumber;

/** What GitHub says: each (base, head) pair's diff id and commits, and each PR's open threads. */
interface Hub {
  diffIds?: Record<string, string>;
  commits?: Record<string, ReadonlyArray<string>>;
  open?: Record<number, number>;
  /** Calls that fail with a 502, by name. */
  failing?: ReadonlyArray<string>;
  /** Calls that meet GitHub's rate limit, by name. */
  limited?: ReadonlyArray<string>;
  /** Every call made, by name. */
  calls?: Array<string>;
}

const LIMIT = new GitHubRateLimited({ until: DateTime.makeUnsafe(NOW + 60_000) });

/** A call `name` answers as `hub` says. */
const answer = <A>(hub: Hub, name: string, ok: () => A) =>
  Effect.suspend((): Effect.Effect<A, GitHubFailed | GitHubRateLimited> => {
    hub.calls?.push(name);
    if (hub.limited?.includes(name)) return Effect.fail(LIMIT);
    if (hub.failing?.includes(name)) return Effect.fail(new GitHubFailed({ reason: "502" }));
    return Effect.succeed(ok());
  });

const github = (hub: Hub) =>
  Layer.succeed(GitHub, {
    diffId: (_: RepoName, base: string, head: string) =>
      answer(hub, "diffId", () => Option.fromNullishOr(hub.diffIds?.[`${base}..${head}`])),
    commits: (_: RepoName, base: string, head: string) =>
      answer(hub, "commits", () => Option.fromNullishOr(hub.commits?.[`${base}..${head}`])),
    unresolvedThreads: (_: RepoName, n: PrNumber) =>
      answer(hub, "unresolvedThreads", () => hub.open?.[n] ?? 0),
  } as unknown as GitHub["Service"]);

const stores = Store.layer.pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })));

const on = { ...ReviewSettings.DEFAULT_SETTINGS, enabled: true };

/** What one ask of the gate recorded, in order. */
interface Recorded {
  readonly pr: number;
  readonly kind: string;
  readonly message: string;
}

/**
 * A step as the queue's `Pending` keeps the gate's writes: each filed under its PR, a later
 * decision for the PR discarding what an earlier one filed. `take` hands over what stands.
 */
const fakeStep = () => {
  const current = new Map<number, string>();
  let rows: Array<{ pr: number; write: Effect.Effect<void, Store.StoreError> }> = [];
  let events: Array<Recorded> = [];
  const step = {
    decide: (n: PrNumber, key: string) => {
      if (current.get(n) === key) return false;
      current.set(n, key);
      rows = rows.filter((r) => r.pr !== n);
      events = events.filter((e) => e.pr !== n);
      return true;
    },
    record: (n: PrNumber, kind: string, message: string) =>
      void events.push({ pr: n, kind, message }),
    writeRows: (n: PrNumber, write: Effect.Effect<void, Store.StoreError>) =>
      void rows.push({ pr: n, write }),
  };
  return {
    step,
    take: () => {
      const made = { rows: rows.map((r) => r.write), events };
      rows = [];
      events = [];
      return made;
    },
  };
};
type FakeStep = ReturnType<typeof fakeStep>;

/**
 * The gate asked of `heads`, as a step would ask it: what it wrote is committed after it answers,
 * unless `commit` is false, as for a step that failed.
 */
const hold = (
  heads: ReadonlyArray<readonly [number, string, number]>,
  options: {
    stacked?: boolean;
    review?: ReviewSettings.ReviewSettings;
    trunk?: string;
    commit?: boolean;
    /** The step, shared by asks of one step. */
    decided?: FakeStep;
  } = {},
) =>
  Effect.gen(function* () {
    const fs = options.decided ?? fakeStep();
    const decided = yield* reviewHold({
      repo: REPO,
      trunk: options.trunk ?? "main",
      review: options.review ?? on,
      stacked: options.stacked ?? false,
      heads: heads.map(([n, h, u]) => [pr(n), h, u] as const),
      now: NOW,
      step: fs.step,
    });
    const { rows, events } = fs.take();
    if (options.commit ?? true) for (const w of rows) yield* w;
    return { ...decided, events: options.commit === false ? [] : events, writes: rows.length };
  });

const decodeJudged = Schema.decodeUnknownSync(Review.Judged);

/** A finding, as the store's tests make one: sent back or not, with a thread or not. */
const judged = (sentBack: boolean, threaded: boolean, id = "f1") =>
  decodeJudged({
    id,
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
    threaded,
    bar: 90,
  });

/** A finished review of PR `n` at `head`, its status `status`. */
const reviewed = (
  n: number,
  head: string,
  status: "approved" | "changes" | "asks",
  diffId: Option.Option<string> = Option.none(),
  extra: {
    sentBack?: boolean;
    threaded?: boolean;
    /** More findings, as (sent back, threaded). */
    more?: ReadonlyArray<readonly [boolean, boolean]>;
    /** The branch it was made for: `main`, the lane's, unless said. */
    trunk?: string;
  } = {},
) =>
  Effect.gen(function* () {
    const store = yield* Store.ReviewStore;
    yield* store.startReview(
      pr(n),
      head,
      extra.trunk ?? "main",
      diffId,
      Option.none(),
      NOW - 10_000,
    );
    const claimed = Option.getOrThrow(yield* store.claimReview(600_000, NOW - 9_000));
    const findings = [
      ...(extra.sentBack === undefined ? [] : [judged(extra.sentBack, extra.threaded ?? true)]),
      ...(extra.more ?? []).map(([b, t], i) => judged(b, t, `f${i + 2}`)),
    ];
    const ok = yield* store.finishReview(
      claimed.id,
      claimed.claim,
      {
        status,
        error: Option.none(),
        refused: false,
        ranOut: Option.none(),
        summary: "s",
        findings,
        asked: [],
      },
      NOW - 8_000,
    );
    expect(ok).toBe(true);
  });

/** PR `n`'s review of `head`, its post dropped as the PR left the queue. */
const dropped = (n: number, head: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql.unsafe(
      "UPDATE reviews SET post_ended = 'dropped' WHERE number = ? AND head_sha = ?",
      [n, head],
    );
  });

/** The reviews whose post is owed again, by PR and round. */
const owedAgain = () =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql.unsafe(
      "SELECT number, post_round AS round, post_owed_at AS at FROM reviews WHERE post_due = 1",
    ),
  );

const run = <A, E>(
  hub: Hub,
  body: Effect.Effect<A, E, Store.ReviewStore | GitHub | SqlClient.SqlClient>,
) => body.pipe(Effect.provide(Layer.mergeAll(stores, github(hub))));

describe("the review gate", () => {
  it.effect("holdsNothingWithTheReviewOff", () =>
    run(
      {},
      Effect.gen(function* () {
        const d = yield* hold([[1, "h1", 2]], {
          review: { ...on, enabled: false, require_resolved: true },
        });
        expect(d).toEqual({
          hold: Option.none(),
          started: false,
          events: [],
          writes: 0,
        });
        expect(yield* (yield* Store.ReviewStore).latestReview(pr(1))).toEqual(Option.none());
      }),
    ),
  );

  it.effect("startsAReviewOfAHeadItHasNone_AndHoldsForIt", () =>
    run(
      { diffIds: { "main..h1": "d1" } },
      Effect.gen(function* () {
        const d = yield* hold([[1, "h1", 0]]);
        expect(d.started).toBe(true);
        expect(d.hold).toEqual(Option.some({ kind: "reviewing" }));
        const r = Option.getOrThrow(yield* (yield* Store.ReviewStore).latestReview(pr(1)));
        expect([r.headSha, r.diffId, r.sinceHead, r.status]).toEqual([
          "h1",
          Option.some("d1"),
          Option.none(),
          "pending",
        ]);
      }),
    ),
  );

  it.effect("letsAnApprovedHeadGoAndStartsNothing", () =>
    run(
      {},
      Effect.gen(function* () {
        yield* reviewed(1, "h1", "approved");
        const d = yield* hold([[1, "h1", 0]]);
        expect(d).toEqual({
          hold: Option.none(),
          started: false,
          events: [],
          writes: 0,
        });
      }),
    ),
  );

  it.effect("carriesAnApprovalToAHeadOfTheSameDiff", () =>
    run(
      { diffIds: { "main..h2": "d1" } },
      Effect.gen(function* () {
        yield* reviewed(1, "h1", "approved", Option.some("d1"));
        const d = yield* hold([[1, "h2", 0]]);
        expect(d.hold).toEqual(Option.none());
        expect(d.started).toBe(false);
        expect(d.events).toEqual([
          {
            pr: 1,
            kind: "review-carried",
            message: "its changes are those of the head it approved",
          },
        ]);
      }),
    ),
  );

  it.effect("readsOnlyTheCommitsPushedOnTopOfAnApprovedHead", () =>
    run(
      {
        diffIds: { "main..h2": "d2" },
        commits: {
          "main..a1b2c3d4e5": ["c1", "a1b2c3d4e5"],
          "main..h2": ["c1", "a1b2c3d4e5", "c3"],
        },
      },
      Effect.gen(function* () {
        yield* reviewed(1, "a1b2c3d4e5", "approved", Option.some("d1"));
        const d = yield* hold([[1, "h2", 0]]);
        expect(d.started).toBe(true);
        expect(d.events).toEqual([
          {
            pr: 1,
            kind: "review-since",
            message:
              "it approved the changes up to a1b2c3d: only the commits pushed after it are reviewed",
          },
        ]);
        const r = Option.getOrThrow(yield* (yield* Store.ReviewStore).latestReview(pr(1)));
        expect([r.headSha, r.sinceHead]).toEqual(["h2", Option.some("a1b2c3d4e5")]);
      }),
    ),
  );

  it.effect("readsOnTopOfARebaseOfTheApprovedHeadWhenItsDiffIsTheApprovedOnes", () =>
    run(
      {
        diffIds: { "main..h2": "d2", "main..r1": "d1" },
        commits: { "main..a1": ["c1", "a1"], "main..h2": ["c1x", "r1", "c3"] },
      },
      Effect.gen(function* () {
        yield* reviewed(1, "a1", "approved", Option.some("d1"));
        const d = yield* hold([[1, "h2", 0]]);
        const r = Option.getOrThrow(yield* (yield* Store.ReviewStore).latestReview(pr(1)));
        expect(r.sinceHead).toEqual(Option.some("r1"));
        expect(d.started).toBe(true);
      }),
    ),
  );

  // Amended, squashed, or a conflict resolved: the older commits changed, so the whole PR.
  it.effect("reviewsTheWholePrWhenItsOlderCommitsChanged", () =>
    run(
      {
        diffIds: { "main..h2": "d2", "main..x1": "dx" },
        commits: { "main..a1": ["c1", "a1"], "main..h2": ["c1", "x1", "c3"] },
      },
      Effect.gen(function* () {
        yield* reviewed(1, "a1", "approved", Option.some("d1"));
        const d = yield* hold([[1, "h2", 0]]);
        expect(d.events).toEqual([]);
        const r = Option.getOrThrow(yield* (yield* Store.ReviewStore).latestReview(pr(1)));
        expect(r.sinceHead).toEqual(Option.none());
      }),
    ),
  );

  it.effect("reviewsTheWholePrWithNoCommitsOnTopOrNoCompareFromGitHub", () =>
    run(
      { commits: { "main..a1": ["c1", "a1"], "main..h2": ["c1", "a1"] } },
      Effect.gen(function* () {
        yield* reviewed(1, "a1", "approved", Option.some("d1"));
        yield* hold([[1, "h2", 0]]);
        const r = Option.getOrThrow(yield* (yield* Store.ReviewStore).latestReview(pr(1)));
        expect(r.sinceHead).toEqual(Option.none());
      }),
    ),
  );

  it.effect("carriesNothingFromAReviewNotApproved", () =>
    run(
      { diffIds: { "main..h2": "d1" } },
      Effect.gen(function* () {
        yield* reviewed(1, "h1", "changes", Option.some("d1"));
        const d = yield* hold([[1, "h2", 0]]);
        expect(d.started).toBe(true);
        expect(d.events).toEqual([]);
      }),
    ),
  );

  // The author resolved every thread of what was sent back to them alone: it goes on.
  it.effect("letsAPrGoWhoseAuthorResolvedWhatWasSentBack", () =>
    run(
      { open: { 1: 0 } },
      Effect.gen(function* () {
        yield* reviewed(1, "h1", "changes", Option.none(), { sentBack: true, threaded: true });
        const d = yield* hold([[1, "h1", 0]]);
        expect(d.hold).toEqual(Option.none());
        expect(d.events).toEqual([
          { pr: 1, kind: "review-resolved", message: "the author resolved every comment" },
        ]);
      }),
    ),
  );

  it.effect("owesAgainTheDroppedPostOfTheApprovedReviewItLetsGo", () =>
    run(
      {},
      Effect.gen(function* () {
        yield* reviewed(1, "h1", "approved");
        yield* dropped(1, "h1");
        const d = yield* hold([[1, "h1", 0]]);
        expect([d.hold, d.writes]).toEqual([Option.none(), 1]);
        expect(yield* owedAgain()).toEqual([{ number: 1, round: 1, at: NOW }]);
      }),
    ),
  );

  it.effect("owesAgainTheDroppedPostOfTheReviewItHoldsOn", () =>
    run(
      { open: { 1: 1 } },
      Effect.gen(function* () {
        yield* reviewed(1, "h1", "changes", Option.none(), { sentBack: true, threaded: false });
        yield* dropped(1, "h1");
        const d = yield* hold([[1, "h1", 0]]);
        expect([d.hold, d.writes]).toEqual([Option.some({ kind: "review_changes" }), 1]);
        expect(yield* owedAgain()).toEqual([{ number: 1, round: 1, at: NOW }]);
      }),
    ),
  );

  it.effect("owesAgainTheDroppedPostOfAHeadsOwnReviewNotTheNewest", () =>
    run(
      { open: { 1: 1 } },
      Effect.gen(function* () {
        yield* reviewed(1, "h1", "changes", Option.none(), { sentBack: true, threaded: false });
        yield* dropped(1, "h1");
        yield* reviewed(1, "h2", "approved");
        // Back on its first head, whose own review stands: its dropped post owed again.
        const d = yield* hold([[1, "h1", 0]]);
        expect(d.writes).toBe(1);
        expect(yield* owedAgain()).toEqual([{ number: 1, round: 1, at: NOW }]);
      }),
    ),
  );

  it.effect("approvesAResolvedReviewBeforeOwingItsDroppedPostAgain", () =>
    run(
      { open: { 1: 0 } },
      Effect.gen(function* () {
        yield* reviewed(1, "h1", "changes", Option.none(), { sentBack: true, threaded: true });
        yield* dropped(1, "h1");
        const d = yield* hold([[1, "h1", 0]]);
        expect([d.hold, d.writes]).toEqual([Option.none(), 1]);
        // Approved as resolved: its post no longer how it ended, nothing owed again.
        expect(yield* owedAgain()).toEqual([]);
        const sql = yield* SqlClient.SqlClient;
        expect(yield* sql.unsafe("SELECT status, post_ended FROM reviews")).toEqual([
          { status: "approved", post_ended: null },
        ]);
      }),
    ),
  );

  it.effect("owesAgainTheDroppedPostOfAReviewThatAsksAHuman", () =>
    run(
      { open: { 1: 1 } },
      Effect.gen(function* () {
        yield* reviewed(1, "h1", "asks");
        yield* dropped(1, "h1");
        const d = yield* hold([[1, "h1", 0]]);
        expect([d.hold, d.writes]).toEqual([Option.some({ kind: "review_asks" }), 1]);
        expect(yield* owedAgain()).toEqual([{ number: 1, round: 1, at: NOW }]);
      }),
    ),
  );

  it.effect("issuesNothingForADroppedPostAtItsLastRound", () =>
    run(
      {},
      Effect.gen(function* () {
        yield* reviewed(1, "h1", "approved");
        yield* dropped(1, "h1");
        const sql = yield* SqlClient.SqlClient;
        // One round below it: owed again, its last.
        yield* sql.unsafe("UPDATE reviews SET post_round = ?", [Store.MAX_POST_ROUNDS - 1]);
        expect((yield* hold([[1, "h1", 0]])).writes).toBe(1);
        expect(yield* owedAgain()).toEqual([{ number: 1, round: Store.MAX_POST_ROUNDS, at: NOW }]);
        // At it: nothing issued.
        yield* sql.unsafe("UPDATE reviews SET post_due = 0, post_ended = 'dropped'");
        expect((yield* hold([[1, "h1", 0]])).writes).toBe(0);
        expect(yield* owedAgain()).toEqual([]);
        // Past it, as a row would be were the cap lowered: nothing issued either.
        yield* sql.unsafe("UPDATE reviews SET post_round = ?", [Store.MAX_POST_ROUNDS + 2]);
        expect((yield* hold([[1, "h1", 0]])).writes).toBe(0);
        expect(yield* owedAgain()).toEqual([]);
      }),
    ),
  );

  it.effect("owesNothingAgainOfAReviewWhosePostWasNotDropped", () =>
    run(
      {},
      Effect.gen(function* () {
        yield* reviewed(1, "h1", "approved");
        const sql = yield* SqlClient.SqlClient;
        yield* sql.unsafe("UPDATE reviews SET post_ended = 'given_up'");
        expect((yield* hold([[1, "h1", 0]])).writes).toBe(0);
        expect(yield* owedAgain()).toEqual([]);
      }),
    ),
  );

  it.effect("holdsAPrWithAThreadStillOpenOnGitHub", () =>
    run(
      { open: { 1: 1 } },
      Effect.gen(function* () {
        yield* reviewed(1, "h1", "changes", Option.none(), { sentBack: true, threaded: true });
        const d = yield* hold([[1, "h1", 0]]);
        expect(d.hold).toEqual(Option.some({ kind: "review_changes" }));
        expect(d.events).toEqual([]);
      }),
    ),
  );

  it.effect("holdsAPrWhoseSentBackFindingHadNoThread", () =>
    run(
      {},
      Effect.gen(function* () {
        yield* reviewed(1, "h1", "changes", Option.none(), { sentBack: true, threaded: false });
        const d = yield* hold([[1, "h1", 0]]);
        expect(d.hold).toEqual(Option.some({ kind: "review_changes" }));
      }),
    ),
  );

  it.effect("holdsForUnresolvedThreadsWhereTheRepoRequiresThem", () =>
    run(
      {},
      Effect.gen(function* () {
        yield* reviewed(1, "h1", "approved");
        const plain = yield* hold([[1, "h1", 2]], { review: { ...on, require_resolved: true } });
        expect(plain.hold).toEqual(Option.some({ kind: "unresolved_threads", count: 2 }));
        const loose = yield* hold([[1, "h1", 2]], { review: { ...on, require_resolved: false } });
        expect(loose.hold).toEqual(Option.none());
      }),
    ),
  );

  // A stack: each layer's changes start at the layer below; the first layer that holds names it.
  it.effect("readsEachLayerFromTheOneBelowAndNamesTheLayerThatHolds", () =>
    run(
      { diffIds: { "main..h1": "d1", "h1..h2": "d2" } },
      Effect.gen(function* () {
        yield* reviewed(1, "h1", "approved", Option.some("d1"));
        const d = yield* hold(
          [
            [1, "h1", 0],
            [2, "h2", 0],
          ],
          { stacked: true },
        );
        expect(d.hold).toEqual(
          Option.some({ kind: "layer", number: 2, hold: { kind: "reviewing" } }),
        );
        const r2 = Option.getOrThrow(yield* (yield* Store.ReviewStore).latestReview(pr(2)));
        expect(r2.diffId).toEqual(Option.some("d2"));
      }),
    ),
  );

  // A stack's rebase (`getting_ready.rs`): the Rust's `settle_reviews` carried each layer's
  // approval to its new head unless the layer's agent resolved a conflict. The port gives the gate
  // nothing from the rebase: it carries a review to a head whose changes, from the layer below,
  // are those it approved, and a layer whose conflict the agent resolved changes, so it is reviewed.
  it.effect("a_clean_rebase_keeps_every_layers_approval", () =>
    run(
      { diffIds: { "main..r1": "d1", "r1..r2": "d2" } },
      Effect.gen(function* () {
        yield* reviewed(1, "h1", "approved", Option.some("d1"));
        yield* reviewed(2, "h2", "approved", Option.some("d2"));
        const d = yield* hold(
          [
            [1, "r1", 0],
            [2, "r2", 0],
          ],
          { stacked: true },
        );
        expect([d.hold, d.started]).toEqual([Option.none(), false]);
        expect(d.events.map((e) => [e.pr, e.kind])).toEqual([
          [1, "review-carried"],
          [2, "review-carried"],
        ]);
      }),
    ),
  );

  it.effect("only_the_layer_whose_conflict_the_agent_resolved_loses_its_approval", () =>
    run(
      { diffIds: { "main..r1": "d1", "r1..r2": "d2-resolved" } },
      Effect.gen(function* () {
        yield* reviewed(1, "h1", "approved", Option.some("d1"));
        yield* reviewed(2, "h2", "approved", Option.some("d2"));
        const d = yield* hold(
          [
            [1, "r1", 0],
            [2, "r2", 0],
          ],
          { stacked: true },
        );
        expect(d.hold).toEqual(
          Option.some({ kind: "layer", number: 2, hold: { kind: "reviewing" } }),
        );
        expect(d.events.filter((e) => e.pr === 1).map((e) => e.kind)).toEqual(["review-carried"]);
        const r2 = Option.getOrThrow(yield* (yield* Store.ReviewStore).latestReview(pr(2)));
        expect([r2.headSha, r2.status]).toEqual(["r2", "pending"]);
        // Reviewed whole: no head it is read since.
        expect(r2.sinceHead).toEqual(Option.none());
      }),
    ),
  );

  // A review left stale by a worker that read GitHub before it caught up runs again.
  it.effect("runsAStaleReviewOfTheHeadAgain", () =>
    run(
      {},
      Effect.gen(function* () {
        const store = yield* Store.ReviewStore;
        yield* store.startReview(pr(1), "h1", "main", Option.none(), Option.none(), NOW - 5_000);
        const claimed = Option.getOrThrow(yield* store.claimReview(600_000, NOW - 4_500));
        yield* store.staleReview(claimed.id, claimed.claim, NOW - 4_000);
        expect(Option.getOrThrow(yield* store.latestReview(pr(1))).status).toBe("stale");
        const d = yield* hold([[1, "h1", 0]]);
        expect(d.started).toBe(true);
        expect(Option.getOrThrow(yield* store.latestReview(pr(1))).status).toBe("pending");
      }),
    ),
  );
  // GitHub could not say what the head changes: no id is kept, and the whole PR is reviewed.
  it.effect("keepsNoDiffIdWhenGitHubCannotReadTheDiff", () =>
    run(
      { failing: ["diffId"] },
      Effect.gen(function* () {
        const d = yield* hold([[1, "h1", 0]]);
        expect(d.started).toBe(true);
        const r = Option.getOrThrow(yield* (yield* Store.ReviewStore).latestReview(pr(1)));
        expect(r.diffId).toEqual(Option.none());
      }),
    ),
  );

  // An approved head without an id is found only as itself under new commits: an id-less head
  // is never "the same diff" as it.
  it.effect("carriesNothingBetweenHeadsWithoutDiffIds", () =>
    run(
      {},
      Effect.gen(function* () {
        yield* reviewed(1, "h1", "approved");
        const d = yield* hold([[1, "h2", 0]]);
        expect(d.started).toBe(true);
        expect(d.events).toEqual([]);
      }),
    ),
  );

  // The newest finished review decides, not a newer one still pending on a head the PR left.
  it.effect("carriesFromTheNewestFinishedReviewPastOneUnfinished", () =>
    run(
      { diffIds: { "main..h3": "d1" } },
      Effect.gen(function* () {
        yield* reviewed(1, "h1", "approved", Option.some("d1"));
        yield* (yield* Store.ReviewStore).startReview(
          pr(1),
          "h2",
          "main",
          Option.some("d2"),
          Option.none(),
          NOW - 1_000,
        );
        const d = yield* hold([[1, "h3", 0]]);
        expect(d.hold).toEqual(Option.none());
        expect(d.events.map((e) => e.kind)).toEqual(["review-carried"]);
      }),
    ),
  );

  // Only an approval reads on from its head: changes asked of a1 say nothing of what is on top.
  it.effect("readsTheWholePrOnTopOfAReviewThatAskedForChanges", () =>
    run(
      {
        diffIds: { "main..h2": "d2" },
        commits: { "main..a1": ["c1", "a1"], "main..h2": ["c1", "a1", "c3"] },
      },
      Effect.gen(function* () {
        yield* reviewed(1, "a1", "changes", Option.some("d1"));
        const d = yield* hold([[1, "h2", 0]]);
        expect(d.events).toEqual([]);
        const r = Option.getOrThrow(yield* (yield* Store.ReviewStore).latestReview(pr(1)));
        expect(r.sinceHead).toEqual(Option.none());
      }),
    ),
  );

  // Resolution is the author's only for what was sent back to them alone: none of these let it on.
  it.effect("holdsWhenTheLaneStillSeesAnOpenThread", () =>
    run(
      { open: { 1: 0 } },
      Effect.gen(function* () {
        yield* reviewed(1, "h1", "changes", Option.none(), { sentBack: true, threaded: true });
        const d = yield* hold([[1, "h1", 1]]);
        expect(d.hold).toEqual(Option.some({ kind: "review_changes" }));
      }),
    ),
  );

  it.effect("holdsWhenNothingWasSentBackToTheAuthor", () =>
    run(
      { open: { 1: 0 } },
      Effect.gen(function* () {
        yield* reviewed(1, "h1", "changes", Option.none(), { sentBack: false, threaded: true });
        const d = yield* hold([[1, "h1", 0]]);
        expect(d.hold).toEqual(Option.some({ kind: "review_changes" }));
      }),
    ),
  );

  it.effect("holdsWhenGitHubCannotSayNoThreadIsOpen", () =>
    run(
      { failing: ["unresolvedThreads"] },
      Effect.gen(function* () {
        yield* reviewed(1, "h1", "changes", Option.none(), { sentBack: true, threaded: true });
        const d = yield* hold([[1, "h1", 0]]);
        expect(d.hold).toEqual(Option.some({ kind: "review_changes" }));
        expect(d.events).toEqual([]);
      }),
    ),
  );

  // A human answered the review's asks with changes: theirs to clear, not the author's threads.
  it.effect("holdsChangesAHumanAskedForThoughTheThreadsAreResolved", () =>
    run(
      { open: { 1: 0 } },
      Effect.gen(function* () {
        yield* reviewed(1, "h1", "asks", Option.none(), { sentBack: true, threaded: true });
        const store = yield* Store.ReviewStore;
        const r = Option.getOrThrow(yield* store.latestReview(pr(1)));
        const answered = yield* store.answerReview(
          r.id,
          { status: "changes", answers: new Map(), by: "maintainer", note: "fix it" },
          NOW - 1_000,
        );
        expect(answered).toBe(true);
        const d = yield* hold([[1, "h1", 0]]);
        expect(d.hold).toEqual(Option.some({ kind: "review_changes" }));
      }),
    ),
  );

  // Of a stack's layers, the lowest with open threads is the one named.
  it.effect("namesTheLowestLayerWithOpenThreads", () =>
    run(
      {},
      Effect.gen(function* () {
        yield* reviewed(1, "h1", "approved");
        yield* reviewed(2, "h2", "approved");
        const d = yield* hold(
          [
            [1, "h1", 1],
            [2, "h2", 3],
          ],
          { stacked: true, review: { ...on, require_resolved: true } },
        );
        expect(d.hold).toEqual(
          Option.some({
            kind: "layer",
            number: 1,
            hold: { kind: "unresolved_threads", count: 1 },
          }),
        );
      }),
    ),
  );

  // Differs on purpose from the Rust, which carried an approval to a head its queue rebased on the
  // job's word: here the gate's own comparison is the only proof, for any head.
  it.effect("reviewsAHeadTheQueueRebasedWhoseChangesDifferFromTheApproved", () =>
    run(
      { diffIds: { "main..r1": "d-other" } },
      Effect.gen(function* () {
        yield* reviewed(1, "v0", "approved", Option.some("d1"));
        const d = yield* hold([[1, "r1", 0]]);
        expect(d.hold).toEqual(Option.some({ kind: "reviewing" }));
        expect(d.events).toEqual([]);
      }),
    ),
  );

  // GitHub's rate limit is the loop's to wait out: never read as "no id", "the whole PR" or
  // "maybe open", and nothing is written.
  for (const call of ["diffId", "commits", "unresolvedThreads"] as const) {
    it.effect(`leavesARateLimitOn${call}ToTheLoop`, () =>
      run(
        {
          limited: [call],
          diffIds: { "main..h2": "d2" },
          commits: { "main..a1": ["c1", "a1"], "main..h2": ["c1", "a1", "c3"] },
          open: { 1: 0 },
        },
        Effect.gen(function* () {
          if (call === "unresolvedThreads") {
            yield* reviewed(1, "h2", "changes", Option.none(), { sentBack: true, threaded: true });
          } else {
            yield* reviewed(1, "a1", "approved", Option.some("d1"));
          }
          const r = yield* Effect.result(hold([[1, "h2", 0]]));
          expect(r._tag === "Failure" && r.failure._tag).toBe("GitHubRateLimited");
          const latest = Option.getOrThrow(yield* (yield* Store.ReviewStore).latestReview(pr(1)));
          expect(latest.status).not.toBe("pending");
        }),
      ),
    );
  }

  // What a step that failed wrote is kept by none: neither the row nor its event. The next step
  // asks again, and keeps both.
  it.effect("keepsNothingOfAnAskWhoseStepFailed", () =>
    run(
      { diffIds: { "main..h2": "d1" } },
      Effect.gen(function* () {
        yield* reviewed(1, "h1", "approved", Option.some("d1"));
        const store = yield* Store.ReviewStore;
        yield* hold([[1, "h2", 0]], { commit: false });
        expect(Option.getOrThrow(yield* store.latestReview(pr(1))).headSha).toBe("h1");
        const again = yield* hold([[1, "h2", 0]]);
        expect(again.events.map((e) => e.kind)).toEqual(["review-carried"]);
        const r = Option.getOrThrow(yield* store.latestReview(pr(1)));
        expect([r.headSha, r.status]).toEqual(["h2", "approved"]);
      }),
    ),
  );

  it.effect("keepsTheAuthorsResolutionInTheReview", () =>
    run(
      { open: { 1: 0 } },
      Effect.gen(function* () {
        yield* reviewed(1, "h1", "changes", Option.none(), { sentBack: true, threaded: true });
        yield* hold([[1, "h1", 0]]);
        const r = Option.getOrThrow(yield* (yield* Store.ReviewStore).latestReview(pr(1)));
        expect(r.status).toBe("approved");
      }),
    ),
  );

  // A lane of another trunk: the bottom layer's changes start there.
  it.effect("readsTheBottomLayerFromTheLanesTrunk", () =>
    run(
      { diffIds: { "release..h2": "d1", "main..h2": "d-main" } },
      Effect.gen(function* () {
        yield* reviewed(1, "h1", "approved", Option.some("d1"), { trunk: "release" });
        const d = yield* hold([[1, "h2", 0]], { trunk: "release" });
        expect(d.events.map((e) => e.kind)).toEqual(["review-carried"]);
      }),
    ),
  );

  // A review still running, or left stale, of a head the PR left decides nothing.
  for (const between of ["running", "stale"] as const) {
    it.effect(`carriesPastA${between}ReviewOfAHeadThePrLeft`, () =>
      run(
        { diffIds: { "main..h3": "d1" } },
        Effect.gen(function* () {
          yield* reviewed(1, "h1", "approved", Option.some("d1"));
          const store = yield* Store.ReviewStore;
          yield* store.startReview(
            pr(1),
            "h2",
            "main",
            Option.some("d2"),
            Option.none(),
            NOW - 1_000,
          );
          const c = Option.getOrThrow(yield* store.claimReview(600_000, NOW - 900));
          if (between === "stale") yield* store.staleReview(c.id, c.claim, NOW - 800);
          const d = yield* hold([[1, "h3", 0]]);
          expect(d.events.map((e) => e.kind)).toEqual(["review-carried"]);
        }),
      ),
    );
  }

  // A review that asks a human is theirs to answer: no thread of the author's settles it, and
  // GitHub is not asked.
  it.effect("asksGitHubNothingOfAReviewThatAsksAHuman", () => {
    const calls: Array<string> = [];
    return run(
      { open: { 1: 0 }, calls },
      Effect.gen(function* () {
        yield* reviewed(1, "h1", "asks", Option.none(), { sentBack: true, threaded: true });
        const d = yield* hold([[1, "h1", 0]]);
        expect(d.hold).toEqual(Option.some({ kind: "review_asks" }));
        expect(calls).toEqual([]);
      }),
    );
  });

  // Every finding sent back had a thread: one without holds, however many others the author
  // resolved.
  it.effect("holdsWhereOneOfTheFindingsSentBackHadNoThread", () =>
    run(
      { open: { 1: 0 } },
      Effect.gen(function* () {
        yield* reviewed(1, "h1", "changes", Option.none(), {
          sentBack: true,
          threaded: true,
          more: [[true, false]],
        });
        const d = yield* hold([[1, "h1", 0]]);
        expect(d.hold).toEqual(Option.some({ kind: "review_changes" }));
      }),
    ),
  );

  // GitHub failed to list the commits: the whole PR is reviewed, as the Rust's.
  it.effect("reviewsTheWholePrWhereGitHubCannotListItsCommits", () =>
    run(
      { failing: ["commits"], diffIds: { "main..h2": "d2" } },
      Effect.gen(function* () {
        yield* reviewed(1, "a1", "approved", Option.some("d1"));
        const d = yield* hold([[1, "h2", 0]]);
        expect(d.hold).toEqual(Option.some({ kind: "reviewing" }));
        const r = Option.getOrThrow(yield* (yield* Store.ReviewStore).latestReview(pr(1)));
        expect([r.headSha, r.sinceHead]).toEqual(["h2", Option.none()]);
      }),
    ),
  );

  // A head whose review went stale keeps that row: its changes being the approved head's, it is
  // reviewed again, never taken for carried, as the store keeps the row it has.
  it.effect("runsAStaleReviewAgainThoughItsChangesAreTheApproved", () =>
    run(
      { diffIds: { "main..h2": "d1" } },
      Effect.gen(function* () {
        yield* reviewed(1, "h1", "approved", Option.some("d1"));
        const store = yield* Store.ReviewStore;
        yield* store.startReview(
          pr(1),
          "h2",
          "main",
          Option.some("d1"),
          Option.none(),
          NOW - 1_000,
        );
        const c = Option.getOrThrow(yield* store.claimReview(600_000, NOW - 900));
        yield* store.staleReview(c.id, c.claim, NOW - 800);
        const d = yield* hold([[1, "h2", 0]]);
        expect(d.hold).toEqual(Option.some({ kind: "reviewing" }));
        expect(d.events).toEqual([]);
        expect(Option.getOrThrow(yield* store.latestReview(pr(1))).status).toBe("pending");
      }),
    ),
  );

  // Pushed back to a head it approved: that approval is the head's, and it goes on.
  it.effect("letsAHeadItApprovedGoWhenThePrComesBackToIt", () =>
    run(
      {},
      Effect.gen(function* () {
        yield* reviewed(1, "h1", "approved");
        yield* reviewed(1, "h2", "changes");
        const d = yield* hold([[1, "h1", 0]]);
        expect(d.hold).toEqual(Option.none());
      }),
    ),
  );

  // Two asks of one PR in one step, all they read the same: the second's decision is the first's,
  // and neither its event nor its row is made twice. Each reads again: what it read is its key.
  it.effect("decidesAPrOnceInOneStepWhileAllItReadsStands", () => {
    const calls: Array<string> = [];
    return run(
      { diffIds: { "main..h2": "d1" }, calls },
      Effect.gen(function* () {
        yield* reviewed(1, "h1", "approved", Option.some("d1"));
        const decided = fakeStep();
        const first = yield* hold([[1, "h2", 0]], { decided, commit: false });
        const second = yield* hold([[1, "h2", 0]], { decided, commit: false });
        expect(first.hold).toEqual(Option.none());
        expect(second.hold).toEqual(Option.none());
        expect([first.writes, second.writes]).toEqual([1, 0]);
        expect(calls.filter((c) => c === "diffId")).toHaveLength(2);
      }),
    );
  });

  // What it lets through on rows yet to commit writes them: a carry, a resolution. An approval
  // already kept writes none.
  it.effect("writesRowsOnlyForWhatItDecidesAnew", () =>
    run(
      { diffIds: { "main..h2": "d1" }, open: { 2: 0 } },
      Effect.gen(function* () {
        yield* reviewed(1, "h1", "approved", Option.some("d1"));
        yield* reviewed(2, "k1", "changes", Option.none(), { sentBack: true, threaded: true });
        yield* reviewed(3, "j1", "approved");
        expect((yield* hold([[1, "h2", 0]])).writes).toBe(1);
        expect((yield* hold([[2, "k1", 0]])).writes).toBe(1);
        expect((yield* hold([[3, "j1", 0]])).writes).toBe(0);
        expect((yield* hold([[1, "h2", 0]])).writes).toBe(0);
      }),
    ),
  );

  // An approved head without an id is found only as itself: GitHub is not asked the id of the
  // commit at its place.
  it.effect("asksNoIdOfACommitWhereTheApprovedHeadHasNone", () => {
    const calls: Array<string> = [];
    return run(
      {
        calls,
        commits: { "main..a1": ["c1", "a1"], "main..h2": ["c1", "x1", "c3"] },
        diffIds: { "main..x1": "d1" },
      },
      Effect.gen(function* () {
        yield* reviewed(1, "a1", "approved");
        const d = yield* hold([[1, "h2", 0]]);
        expect(d.hold).toEqual(Option.some({ kind: "reviewing" }));
        expect(calls.filter((c) => c === "diffId")).toHaveLength(1);
      }),
    );
  });

  // Back at a head it approved: no review starts, and no worker is woken.
  it.effect("startsNothingForAHeadThePrCameBackTo", () =>
    run(
      {},
      Effect.gen(function* () {
        yield* reviewed(1, "h1", "approved");
        yield* reviewed(1, "h2", "changes");
        const d = yield* hold([[1, "h1", 0]]);
        expect([d.hold, d.started, d.writes, d.events]).toEqual([Option.none(), false, 0, []]);
      }),
    ),
  );

  // A step that sees the PR at another head decides that head afresh.
  it.effect("decidesAnotherHeadOfThePrInOneStepAfresh", () =>
    run(
      {},
      Effect.gen(function* () {
        yield* reviewed(1, "h1", "approved");
        const decided = fakeStep();
        const first = yield* hold([[1, "h1", 0]], { decided });
        const second = yield* hold([[1, "h2", 0]], { decided });
        expect(first.hold).toEqual(Option.none());
        expect(second.hold).toEqual(Option.some({ kind: "reviewing" }));
      }),
    ),
  );

  // A layer whose layer below moved within the step is decided afresh: its changes start elsewhere.
  it.effect("decidesALayerAfreshWhenTheLayerBelowItMoved", () =>
    run(
      { diffIds: { "h1..h2": "d2", "g1..h2": "d-other" } },
      Effect.gen(function* () {
        yield* reviewed(1, "h1", "approved");
        yield* reviewed(1, "g1", "approved");
        yield* reviewed(2, "h0", "approved", Option.some("d2"));
        const decided = fakeStep();
        const first = yield* hold(
          [
            [1, "h1", 0],
            [2, "h2", 0],
          ],
          { decided, stacked: true, commit: false },
        );
        const second = yield* hold(
          [
            [1, "g1", 0],
            [2, "h2", 0],
          ],
          { decided, stacked: true, commit: false },
        );
        expect(first.hold).toEqual(Option.none());
        expect(second.hold).toEqual(
          Option.some({ kind: "layer", number: 2, hold: { kind: "reviewing" } }),
        );
      }),
    ),
  );

  // Two PRs at one commit in one step: each is decided from its own reviews.
  it.effect("decidesEachPrAtOneCommitFromItsOwnReviews", () =>
    run(
      {},
      Effect.gen(function* () {
        yield* reviewed(1, "h", "approved");
        const decided = fakeStep();
        const first = yield* hold([[1, "h", 0]], { decided });
        const second = yield* hold([[2, "h", 0]], { decided });
        expect(first.hold).toEqual(Option.none());
        expect(second.hold).toEqual(Option.some({ kind: "reviewing" }));
      }),
    ),
  );

  // A stack whose bottom layer starts a review wakes the worker, whatever the layers above.
  it.effect("startsAReviewForAnyLayerOfAStack", () =>
    run(
      {},
      Effect.gen(function* () {
        yield* reviewed(2, "h2", "approved");
        const d = yield* hold(
          [
            [1, "h1", 0],
            [2, "h2", 0],
          ],
          { stacked: true },
        );
        expect(d.started).toBe(true);
      }),
    ),
  );

  // Back at a head it approved with commits pushed on it since: nothing is written, and no
  // "review-since" told, as no review starts. Rows that change nothing would hold a merge.
  it.effect("writesAndTellsNothingBackAtAnApprovedHeadWithCommitsOnTop", () =>
    run(
      {
        diffIds: { "main..a2": "d2" },
        commits: { "main..a1": ["c1", "a1"], "main..a2": ["c1", "a1", "c3"] },
      },
      Effect.gen(function* () {
        yield* reviewed(1, "a1", "approved", Option.some("d1"));
        yield* reviewed(1, "a2", "approved", Option.some("d2"));
        yield* reviewed(1, "a3", "changes");
        const d = yield* hold([[1, "a2", 0]]);
        expect([d.hold, d.started, d.writes, d.events]).toEqual([Option.none(), false, 0, []]);
      }),
    ),
  );

  // A stack's upper layer carried an approval in one ask of a step; the layer below moves before
  // the next ask of that step, and the layer's changes are another diff now: the step commits the
  // review that starts, and nothing of the carry it superseded. F5-519-1.
  it.effect("commitsNothingOfACarryALaterAskOfTheStepSuperseded", () =>
    run(
      { diffIds: { "h1..h2": "d2", "g1..h2": "d-other" } },
      Effect.gen(function* () {
        yield* reviewed(1, "h1", "approved");
        yield* reviewed(1, "g1", "approved");
        yield* reviewed(2, "h0", "approved", Option.some("d2"));
        const fs = fakeStep();
        const ask = (below: string) =>
          reviewHold({
            repo: REPO,
            trunk: "main",
            review: on,
            stacked: true,
            heads: [
              [pr(1), below, 0],
              [pr(2), "h2", 0],
            ],
            now: NOW,
            step: fs.step,
          });
        expect((yield* ask("h1")).hold).toEqual(Option.none());
        expect((yield* ask("g1")).hold).toEqual(
          Option.some({ kind: "layer", number: 2, hold: { kind: "reviewing" } }),
        );
        const { rows, events } = fs.take();
        for (const w of rows) yield* w;
        const latest = Option.getOrThrow(yield* (yield* Store.ReviewStore).latestReview(pr(2)));
        expect([latest.headSha, latest.status, latest.diffId]).toEqual([
          "h2",
          "pending",
          Option.some("d-other"),
        ]);
        expect(events.map((e) => e.kind)).not.toContain("review-carried");
      }),
    ),
  );

  // Back at a head whose own review asked for changes: it holds as that review does, and nothing
  // is written, told or read of GitHub for it.
  it.effect("holdsAHeadThePrCameBackToAsItsOwnReviewDoes", () => {
    const calls: Array<string> = [];
    return run(
      { calls },
      Effect.gen(function* () {
        yield* reviewed(1, "h1", "changes");
        yield* reviewed(1, "h2", "approved");
        const d = yield* hold([[1, "h1", 0]]);
        expect(d.hold).toEqual(Option.some({ kind: "review_changes" }));
        expect([d.started, d.writes, d.events]).toEqual([false, 0, []]);
        expect(calls).toEqual([]);
      }),
    );
  });

  // Back at an approved head with approved commits under it: what was approved after is not
  // read, nor told as "review-since"; no GitHub call is made for it.
  it.effect("readsNothingOfGitHubForAHeadWithItsOwnReview", () => {
    const calls: Array<string> = [];
    return run(
      {
        calls,
        diffIds: { "main..a2": "d2", "main..a1": "d1" },
        commits: { "main..a1": ["c1", "a1"], "main..a2": ["c1", "a1", "a2"] },
      },
      Effect.gen(function* () {
        yield* reviewed(1, "a2", "approved", Option.some("d2"));
        yield* reviewed(1, "a1", "approved", Option.some("d1"));
        const d = yield* hold([[1, "a2", 0]]);
        expect([d.hold, d.started, d.writes, d.events]).toEqual([Option.none(), false, 0, []]);
        expect(calls).toEqual([]);
      }),
    );
  });

  // The layer below moves and moves back within one step: the step commits the carry of the last
  // decision, and nothing of the review the one between would have started.
  it.effect("commitsTheDecisionAStepCameBackTo", () =>
    run(
      { diffIds: { "h1..h2": "d2", "g1..h2": "d-other" } },
      Effect.gen(function* () {
        yield* reviewed(1, "h1", "approved");
        yield* reviewed(1, "g1", "approved");
        yield* reviewed(2, "h0", "approved", Option.some("d2"));
        const fs = fakeStep();
        const ask = (below: string) =>
          reviewHold({
            repo: REPO,
            trunk: "main",
            review: on,
            stacked: true,
            heads: [
              [pr(1), below, 0],
              [pr(2), "h2", 0],
            ],
            now: NOW,
            step: fs.step,
          });
        yield* ask("h1");
        yield* ask("g1");
        expect((yield* ask("h1")).hold).toEqual(Option.none());
        const { rows, events } = fs.take();
        for (const w of rows) yield* w;
        const latest = Option.getOrThrow(yield* (yield* Store.ReviewStore).latestReview(pr(2)));
        expect([latest.headSha, latest.status]).toEqual(["h2", "approved"]);
        expect(events.filter((e) => e.pr === 2).map((e) => e.kind)).toEqual(["review-carried"]);
      }),
    ),
  );

  // A thread opened between two asks of one step, on a head whose review the author resolved: the
  // second ask reads one unresolved, which the first did not, so it decides again; the step
  // commits no approval of the first, and its event is gone. F6-519-1.
  it.effect("decidesAgainWhenAThreadOpensBetweenTwoAsksOfAStep", () =>
    run(
      { open: { 1: 0 } },
      Effect.gen(function* () {
        yield* reviewed(1, "h1", "changes", Option.none(), { sentBack: true, threaded: true });
        const fs = fakeStep();
        const ask = (unresolved: number) =>
          reviewHold({
            repo: REPO,
            trunk: "main",
            review: { ...on, require_resolved: false },
            stacked: false,
            heads: [[pr(1), "h1", unresolved]],
            now: NOW,
            step: fs.step,
          });
        expect((yield* ask(0)).hold).toEqual(Option.none());
        expect((yield* ask(1)).hold).toEqual(Option.some({ kind: "review_changes" }));
        const { rows, events } = fs.take();
        for (const w of rows) yield* w;
        const latest = Option.getOrThrow(yield* (yield* Store.ReviewStore).latestReview(pr(1)));
        expect(latest.status).toBe("changes");
        expect(events.map((e) => e.kind)).toEqual([]);
      }),
    ),
  );

  // The other way: a thread unresolved at the first ask, resolved at the second. The second
  // decides again, and the step commits the approval of the resolution.
  it.effect("decidesAgainWhenAThreadIsResolvedBetweenTwoAsksOfAStep", () =>
    run(
      { open: { 1: 0 } },
      Effect.gen(function* () {
        yield* reviewed(1, "h1", "changes", Option.none(), { sentBack: true, threaded: true });
        const fs = fakeStep();
        const ask = (unresolved: number) =>
          reviewHold({
            repo: REPO,
            trunk: "main",
            review: { ...on, require_resolved: false },
            stacked: false,
            heads: [[pr(1), "h1", unresolved]],
            now: NOW,
            step: fs.step,
          });
        expect((yield* ask(1)).hold).toEqual(Option.some({ kind: "review_changes" }));
        expect((yield* ask(0)).hold).toEqual(Option.none());
        const { rows, events } = fs.take();
        for (const w of rows) yield* w;
        const latest = Option.getOrThrow(yield* (yield* Store.ReviewStore).latestReview(pr(1)));
        expect(latest.status).toBe("approved");
        expect(events.map((e) => e.kind)).toEqual(["review-resolved"]);
      }),
    ),
  );

  // The review turned off between two asks of a step: the second decides nothing is held, and
  // what the first wrote goes with its decision.
  it.effect("keepsNothingOfAnAskBeforeTheReviewWasTurnedOffInTheStep", () =>
    run(
      { open: { 1: 0 } },
      Effect.gen(function* () {
        yield* reviewed(1, "h1", "changes", Option.none(), { sentBack: true, threaded: true });
        const fs = fakeStep();
        const ask = (enabled: boolean) =>
          reviewHold({
            repo: REPO,
            trunk: "main",
            review: { ...on, enabled, require_resolved: false },
            stacked: false,
            heads: [[pr(1), "h1", 0]],
            now: NOW,
            step: fs.step,
          });
        yield* ask(true);
        expect((yield* ask(false)).hold).toEqual(Option.none());
        const { rows, events } = fs.take();
        for (const w of rows) yield* w;
        const latest = Option.getOrThrow(yield* (yield* Store.ReviewStore).latestReview(pr(1)));
        expect(latest.status).toBe("changes");
        expect(events).toEqual([]);
      }),
    ),
  );

  // An earlier review behind a pending one of another head, approved between two asks of a step:
  // the second carries it to the head, as a fresh step would.
  it.effect("decidesAgainWhenAnEarlierReviewChangesBetweenTwoAsksOfAStep", () =>
    run(
      { open: { 1: 0 }, diffIds: { "main..h1": "d1", "main..h2": "d1" } },
      Effect.gen(function* () {
        const store = yield* Store.ReviewStore;
        yield* reviewed(1, "h1", "changes", Option.some("d1"), { sentBack: true, threaded: true });
        const earlier = Option.getOrThrow(yield* store.latestReview(pr(1)));
        yield* store.startReview(pr(1), "hp", "main", Option.none(), Option.none(), NOW - 5_000);
        const fs = fakeStep();
        const ask = () =>
          reviewHold({
            repo: REPO,
            trunk: "main",
            review: { ...on, require_resolved: false },
            stacked: false,
            heads: [[pr(1), "h2", 0]],
            now: NOW,
            step: fs.step,
          });
        yield* ask();
        yield* store.approveResolved(earlier.id, NOW - 4_000);
        yield* ask();
        const { rows, events } = fs.take();
        for (const w of rows) yield* w;
        expect(events.map((e) => e.kind)).toEqual(["review-carried"]);
        const reviews = yield* store.reviewsOf(pr(1), 100);
        expect(reviews.find((r) => r.headSha === "h2")?.status).toBe("approved");
      }),
    ),
  );
});

// A review is of a PR on the branch it merges into: an approval made for another branch is not
// what a new head goes on from. One made before the branch was kept answers for any.
describe("the review gate over a PR's branch", () => {
  const latest = Effect.flatMap(Store.ReviewStore, (s) => s.latestReview(pr(1))).pipe(
    Effect.map(Option.getOrThrow),
  );
  const fromBefore = (head: string) =>
    Effect.flatMap(SqlClient.SqlClient, (sql) =>
      sql.unsafe("UPDATE reviews SET trunk = NULL WHERE head_sha = ?", [head]),
    );

  it.effect("reviewsWholeAPushWithTheSameChangesAfterTheBranchChanged", () =>
    run(
      { diffIds: { "release..h2": "d1" } },
      Effect.gen(function* () {
        yield* reviewed(1, "h1", "approved", Option.some("d1"), { trunk: "main" });
        const d = yield* hold([[1, "h2", 0]], { trunk: "release" });
        expect([d.hold, d.started, d.events]).toEqual([
          Option.some({ kind: "reviewing" }),
          true,
          [],
        ]);
        const r = yield* latest;
        expect([r.headSha, r.status, r.trunk, r.sinceHead, r.diffId]).toEqual([
          "h2",
          "pending",
          Option.some("release"),
          Option.none(),
          Option.some("d1"),
        ]);
      }),
    ),
  );

  it.effect("reviewsWholeCommitsPushedOnTopAfterTheBranchChanged", () =>
    run(
      {
        diffIds: { "release..h2": "d2" },
        commits: { "release..a1": ["c1", "a1"], "release..h2": ["c1", "a1", "c3"] },
      },
      Effect.gen(function* () {
        yield* reviewed(1, "a1", "approved", Option.some("d1"), { trunk: "main" });
        const d = yield* hold([[1, "h2", 0]], { trunk: "release" });
        expect([d.started, d.events]).toEqual([true, []]);
        const r = yield* latest;
        expect([r.headSha, r.trunk, r.sinceHead]).toEqual([
          "h2",
          Option.some("release"),
          Option.none(),
        ]);
      }),
    ),
  );

  it.effect("goesOnFromAnApprovalMadeBeforeTheBranchWasKept", () =>
    run(
      {
        diffIds: { "release..h2": "d2", "release..h3": "d1" },
        commits: { "release..a1": ["c1", "a1"], "release..h2": ["c1", "a1", "c3"] },
      },
      Effect.gen(function* () {
        yield* reviewed(1, "a1", "approved", Option.some("d1"), { trunk: "main" });
        yield* fromBefore("a1");
        // With commits on top: only those.
        const since = yield* hold([[1, "h2", 0]], { trunk: "release" });
        expect(since.events.map((e) => e.kind)).toEqual(["review-since"]);
        expect((yield* latest).sinceHead).toEqual(Option.some("a1"));
        // The same changes: carried, for the branch it merges into now.
        const carried = yield* hold([[1, "h3", 0]], { trunk: "release" });
        expect([carried.hold, carried.events.map((e) => e.kind)]).toEqual([
          Option.none(),
          ["review-carried"],
        ]);
        const r = yield* latest;
        expect([r.headSha, r.status, r.trunk]).toEqual(["h3", "approved", Option.some("release")]);
      }),
    ),
  );

  it.effect("makesEachLayersReviewForTheLanesBranchNotTheLayerBelow", () =>
    run(
      {},
      Effect.gen(function* () {
        yield* hold(
          [
            [1, "a", 0],
            [2, "b", 0],
          ],
          { stacked: true, trunk: "release" },
        );
        const store = yield* Store.ReviewStore;
        for (const n of [1, 2])
          expect(Option.getOrThrow(yield* store.latestReview(pr(n))).trunk).toEqual(
            Option.some("release"),
          );
      }),
    ),
  );
});

// A review of the head made for another branch than the lane's holds the unit as that: nothing of
// it is started, approved, owed again or changed, and GitHub is asked nothing. Back on its own
// branch at the same head, it answers again.
describe("the review gate over a review of the head made for another branch", () => {
  const RETARGETED = { kind: "review_retargeted", reviewed_for: "main", trunk: "release" } as const;
  const row = Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql.unsafe(
      "SELECT id, status, trunk, post_ended, post_due, updated_at FROM reviews WHERE number = 1",
    ),
  );

  for (const status of ["approved", "changes", "asks"] as const)
    it.effect(`holdsAsMadeForAnotherBranch: ${status}`, () => {
      const calls: Array<string> = [];
      return run(
        { open: { 1: 0 }, calls },
        Effect.gen(function* () {
          yield* reviewed(1, "h1", status, Option.some("d1"), {
            trunk: "main",
            sentBack: status === "changes" ? true : undefined,
          });
          const before = yield* row;
          const d = yield* hold([[1, "h1", 0]], { trunk: "release" });
          expect([d.hold, d.started, d.writes, d.events]).toEqual([
            Option.some(RETARGETED),
            false,
            0,
            [],
          ]);
          expect(calls).toEqual([]);
          expect(yield* row).toEqual(before);
          // Back on the branch it was made for, at the same head: it answers again, threads the
          // author resolved approving what was sent back.
          const back = yield* hold([[1, "h1", 0]], { trunk: "main" });
          expect(back.hold).toEqual(
            status === "asks" ? Option.some({ kind: "review_asks" }) : Option.none(),
          );
        }),
      );
    });

  it.effect("owesNoDroppedPostAgainUntilBackOnItsBranch", () =>
    run(
      {},
      Effect.gen(function* () {
        yield* reviewed(1, "h1", "changes", Option.none(), { trunk: "main", sentBack: true });
        yield* dropped(1, "h1");
        const d = yield* hold([[1, "h1", 1]], { trunk: "release" });
        expect(d.hold).toEqual(Option.some(RETARGETED));
        expect(yield* owedAgain()).toEqual([]);
        yield* hold([[1, "h1", 1]], { trunk: "main" });
        expect((yield* owedAgain()).length).toBe(1);
      }),
    ),
  );

  it.effect("holdsForAReviewOfTheHeadNotTheLatest", () =>
    run(
      { diffIds: { "release..h1": "d1" } },
      Effect.gen(function* () {
        yield* reviewed(1, "h1", "approved", Option.some("d1"), { trunk: "main" });
        yield* reviewed(1, "h2", "approved", Option.some("d2"), { trunk: "main" });
        // Back on h1, which only a review made for main has.
        const d = yield* hold([[1, "h1", 0]], { trunk: "release" });
        expect([d.hold, d.writes]).toEqual([Option.some(RETARGETED), 0]);
      }),
    ),
  );

  it.effect("startsAStaleReviewOfTheHeadAgainForTheLanesBranch", () =>
    run(
      { diffIds: { "release..h1": "d9" } },
      Effect.gen(function* () {
        const store = yield* Store.ReviewStore;
        yield* store.startReview(
          pr(1),
          "h1",
          "main",
          Option.some("d1"),
          Option.none(),
          NOW - 5_000,
        );
        const c = Option.getOrThrow(yield* store.claimReview(600_000, NOW - 4_500));
        yield* store.staleReview(c.id, c.claim, NOW - 4_000);
        const d = yield* hold([[1, "h1", 0]], { trunk: "release" });
        expect([d.hold, d.started]).toEqual([Option.some({ kind: "reviewing" }), true]);
        const r = Option.getOrThrow(yield* store.latestReview(pr(1)));
        expect([r.id, r.status, r.trunk, r.diffId]).toEqual([
          c.id,
          "pending",
          Option.some("release"),
          Option.some("d9"),
        ]);
      }),
    ),
  );

  it.effect("letsOnAReviewFromBeforeTheBranchWasKept", () =>
    run(
      {},
      Effect.gen(function* () {
        yield* reviewed(1, "h1", "approved", Option.some("d1"), { trunk: "main" });
        yield* Effect.flatMap(SqlClient.SqlClient, (sql) =>
          sql.unsafe("UPDATE reviews SET trunk = NULL"),
        );
        const d = yield* hold([[1, "h1", 0]], { trunk: "release" });
        expect(d.hold).toEqual(Option.none());
      }),
    ),
  );

  it.effect("namesTheLayerAStackIsHeldOn", () =>
    run(
      {},
      Effect.gen(function* () {
        yield* reviewed(1, "a", "approved", Option.none(), { trunk: "release" });
        yield* reviewed(2, "b", "approved", Option.none(), { trunk: "main" });
        const d = yield* hold(
          [
            [1, "a", 0],
            [2, "b", 0],
          ],
          { stacked: true, trunk: "release" },
        );
        expect(d.hold).toEqual(Option.some({ kind: "layer", number: 2, hold: RETARGETED }));
      }),
    ),
  );
});
