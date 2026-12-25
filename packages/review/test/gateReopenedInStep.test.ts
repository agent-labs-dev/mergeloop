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
const baseStores = Layer.mergeAll(Store.layer, Store.QueueStore.layer, Analytics.off, noJobs).pipe(
  Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })),
);

const finding = Schema.decodeUnknownSync(Review.Judged)({
  id: "f1",
  kind: "security",
  title: "t",
  file: "a.rs",
  line: 3,
  confidence: 90,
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
  bar: 60,
});

const layer1 = {
  number: pr(1),
  viewerDidAuthor: false,
  details: { ...PullRequest.emptyPrDetails, latestOpinionatedReviews: [] },
} as unknown as PullRequest.PullRequest;

const seedChanges = Effect.gen(function* () {
  const store = yield* Store.ReviewStore;
  yield* store.startReview(pr(1), "h1", "main", Option.some("d1"), Option.none(), NOW - 10_000);
  const c = Option.getOrThrow(yield* store.claimReview(600_000, NOW - 9_000));
  yield* store.finishReview(
    c.id,
    c.claim,
    {
      status: "changes",
      error: Option.none(),
      refused: false,
      ranOut: Option.none(),
      summary: "fix this",
      findings: [finding],
      asked: [],
    },
    NOW - 8_000,
  );
});

// F6-519-1, as the review wrote it: a thread reopened between two asks of one step discards the
// first ask's approval of the resolution.
describe("a thread reopened between two asks of one step", () => {
  it.effect("discardsApproveResolvedWhenAThreadReopensInTheSameStep", () =>
    Effect.gen(function* () {
      yield* seedChanges;
      let openThreads = 0;
      const approved: Array<readonly [number, string]> = [];
      const gh = Layer.succeed(GitHub, {
        diffId: () => Effect.succeedNone,
        commits: () => Effect.succeedNone,
        unresolvedThreads: () => Effect.succeed(openThreads),
        dismissReviewsMarked: () => Effect.void,
        approve: (_: RepoName, n: PrNumber, sha: string) =>
          Effect.sync(() => void approved.push([n, sha])),
      } as unknown as GitHub["Service"]);

      const gate = yield* reviewGate({
        repo: REPO,
        sandbox: true,
        settingsOf: () =>
          Effect.succeed({
            ...ReviewSettings.DEFAULT_SETTINGS,
            enabled: true,
            require_resolved: false,
          }),
        now: Effect.succeed(NOW),
      });

      const p = new Pending("k", NOW);
      const h1 = yield* gate
        .hold(defaultSettings(), false, [[pr(1), "h1", 0]], "main", p.gate, [layer1])
        .pipe(Effect.provide(gh));
      expect(h1).toEqual(Option.none());

      openThreads = 1;
      const h2 = yield* gate
        .hold(defaultSettings(), false, [[pr(1), "h1", 1]], "main", p.gate, [layer1])
        .pipe(Effect.provide(gh));
      expect(h2).toEqual(Option.some({ kind: "review_changes" }));

      yield* p.commit(Option.none()).pipe(Effect.provide(gh));
      const latest = Option.getOrThrow(yield* (yield* Store.ReviewStore).latestReview(pr(1)));
      expect(latest.status).toBe("changes");
      expect(approved).toEqual([]);
    }).pipe(Effect.provide(baseStores)),
  );
});
