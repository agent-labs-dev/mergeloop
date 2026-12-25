// The review gate as the queue's seam (`ReviewGate`), against the Rust's `review_hold` and
// `pass_review` (`crates/mergepatrol/src/queue.rs`): over a real `ReviewStore` on SQLite, a step
// that commits what the gate wrote once it answers, and a GitHub, given with each ask, that
// records its writes.
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import { type PrNumber, RepoName, Review, ReviewSettings } from "@mergeloop/core";
import { GitHub, GitHubFailed, GitHubRateLimited, PullRequest } from "@mergeloop/github";
import { defaultSettings, type ReviewGate, ReviewUnavailable } from "@mergeloop/queue";
import * as Store from "@mergeloop/store";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { REVIEW_MARKS, reviewGate } from "../src/index.ts";

const REPO = Option.getOrThrow(RepoName.parse("o/r"));
const NOW = 1_800_000_000_000;
const pr = (n: number) => n as PrNumber;
const SETTINGS = defaultSettings();

interface Hub {
  diffIds?: Record<string, string>;
  /** Writes that GitHub refuses for PR 1, by name. */
  refusing?: ReadonlyArray<string>;
  /** Writes that meet GitHub's rate limit, by name. */
  limited?: ReadonlyArray<string>;
}

const writes: Array<ReadonlyArray<unknown>> = [];

const write = (hub: Hub, name: string, n: number, done: () => void) =>
  Effect.suspend((): Effect.Effect<number, GitHubFailed | GitHubRateLimited> => {
    if (hub.limited?.includes(name)) {
      return Effect.fail(new GitHubRateLimited({ until: DateTime.makeUnsafe(NOW + 60_000) }));
    }
    if (hub.refusing?.includes(name) && n === 1) {
      return Effect.fail(new GitHubFailed({ reason: "422" }));
    }
    done();
    return Effect.succeed(1);
  });

const github = (hub: Hub) =>
  Layer.succeed(GitHub, {
    diffId: (_: RepoName, base: string, head: string) =>
      Effect.succeed(Option.fromNullishOr(hub.diffIds?.[`${base}..${head}`])),
    commits: () => Effect.succeedNone,
    unresolvedThreads: () => Effect.succeed(0),
    approve: (_: RepoName, n: PrNumber, head: string, body: string) =>
      write(hub, "approve", n, () => void writes.push(["approve", n, head, body])),
    dismissReviewsMarked: (
      _: RepoName,
      n: PrNumber,
      marks: ReadonlyArray<string>,
      message: string,
    ) => write(hub, "dismiss", n, () => void writes.push(["dismiss", n, marks, message])),
  } as unknown as GitHub["Service"]);

const stores = Store.layer.pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })));

const on = { ...ReviewSettings.DEFAULT_SETTINGS, enabled: true };
const off = { ...ReviewSettings.DEFAULT_SETTINGS, enabled: false };

/** The gate, its review settings as `settings` answers each read; with a sandbox or none. */
const gateWith = (
  settings: () => Effect.Effect<ReviewSettings.ReviewSettings, ReviewUnavailable>,
  sandbox = true,
): Effect.Effect<ReviewGate["Service"], never, Store.ReviewStore> =>
  reviewGate({ repo: REPO, sandbox, settingsOf: settings, now: Effect.succeed(NOW) });
const fixed = (review: ReviewSettings.ReviewSettings) => () => Effect.succeed(review);

/** A PR as GitHub reads it, with its latest reviews: MergeLoop's own, a person's. */
const layer = (
  n: number,
  opts: {
    ours?: "APPROVED" | "CHANGES_REQUESTED";
    theirs?: "APPROVED" | "CHANGES_REQUESTED";
    authored?: boolean;
  } = {},
): PullRequest.PullRequest =>
  ({
    number: pr(n),
    viewerDidAuthor: opts.authored ?? false,
    details: {
      ...PullRequest.emptyPrDetails,
      latestOpinionatedReviews: [
        ...(opts.ours === undefined
          ? []
          : [{ state: opts.ours, author: Option.none(), viewerDidAuthor: true }]),
        ...(opts.theirs === undefined
          ? []
          : [{ state: opts.theirs, author: Option.none(), viewerDidAuthor: false }]),
      ],
    },
  }) as unknown as PullRequest.PullRequest;

/**
 * Asks `g` as a step does: GitHub given with the ask; what the gate wrote committed after it
 * answers, unless `commit` is false, as for a step that failed; its writes on GitHub made after
 * the commit, unless `after` is false, as for one cut short there, and of no PR in `dropped`, as
 * for PRs the step refused. `decided` is the step, shared by asks of one step: each write filed
 * under its PR, a later decision for the PR discarding an earlier one's, as the queue's step does.
 */
/** What the asks of one step share: its decisions, by PR, and its memo. */
const stepShared = () => ({
  current: new Map<number, string>(),
  events: [] as Array<readonly [number, string, string]>,
  rows: [] as Array<readonly [number, Effect.Effect<void, Store.StoreError>]>,
  later: [] as Array<{
    prs: ReadonlyArray<number>;
    write: Effect.Effect<void, GitHubRateLimited, GitHub>;
  }>,
});
type Shared = ReturnType<typeof stepShared>;

/** The step `shared` committing: its rows, then what GitHub is shown, but of `dropped`. */
const commitStep = (
  shared: Shared,
  hub: Hub,
  options: { after?: boolean; dropped?: ReadonlyArray<number> } = {},
) =>
  Effect.gen(function* () {
    for (const [, w] of shared.rows) yield* w;
    if (options.after === false) return;
    for (const { prs, write } of shared.later) {
      if (prs.some((n) => options.dropped?.includes(n))) continue;
      yield* write.pipe(Effect.provide(github(hub)));
    }
  });

const ask = (
  g: ReviewGate["Service"],
  hub: Hub,
  heads: ReadonlyArray<readonly [number, string]>,
  layers: ReadonlyArray<PullRequest.PullRequest>,
  options: {
    stacked?: boolean;
    trunk?: string;
    commit?: boolean;
    after?: boolean;
    dropped?: ReadonlyArray<number>;
    /** The step this ask is one of, committed by `commitStep`; else its own, committed now. */
    decided?: Shared;
  } = {},
) =>
  Effect.gen(function* () {
    const shared = options.decided ?? stepShared();
    const held = yield* g
      .hold(
        SETTINGS,
        options.stacked ?? false,
        heads.map(([n, h]) => [pr(n), h, 0] as const),
        options.trunk ?? "main",
        {
          decide: (n, key) => {
            if (shared.current.get(n) === key) return false;
            shared.current.set(n, key);
            shared.rows = shared.rows.filter(([m]) => m !== n);
            shared.events = shared.events.filter(([m]) => m !== n);
            shared.later = shared.later.filter((l) => !l.prs.includes(n));
            return true;
          },
          record: (n, k, m) => void shared.events.push([n, k, m]),
          writeRows: (n, w) => void shared.rows.push([n, w]),
          afterCommit: (prs, write) => {
            shared.later = [
              ...shared.later.filter((l) => !l.prs.some((n) => prs.includes(n))),
              { prs, write },
            ];
          },
        },
        layers,
      )
      .pipe(Effect.provide(github(hub)));
    /** What GitHub was shown before the step committed. */
    const before = [...writes];
    const events = [...shared.events];
    if (options.commit === false || options.decided !== undefined) return { held, events, before };
    yield* commitStep(shared, hub, options);
    return { held, events, before };
  });

const run = <A, E>(body: Effect.Effect<A, E, Store.ReviewStore>) =>
  Effect.suspend(() => {
    writes.length = 0;
    return body.pipe(Effect.provide(stores));
  });

/** A finished review of PR `n` at `head`, approved. */
const approvedAt = (
  n: number,
  head: string,
  diffId: Option.Option<string> = Option.none(),
  trunk = "main",
) =>
  Effect.gen(function* () {
    const store = yield* Store.ReviewStore;
    yield* store.startReview(pr(n), head, trunk, diffId, Option.none(), NOW - 10_000);
    const c = Option.getOrThrow(yield* store.claimReview(600_000, NOW - 9_000));
    yield* store.finishReview(
      c.id,
      c.claim,
      {
        status: "approved",
        error: Option.none(),
        refused: false,
        ranOut: Option.none(),
        summary: "s",
        findings: [],
        asked: [],
      },
      NOW - 8_000,
    );
  });

const approveBody = (short: string) =>
  `MergeLoop's review approves \`${short}\`: nothing it found holds this PR.`;
const DISMISSED = "MergeLoop's review no longer holds this PR.";

describe("the review gate's hold", () => {
  // Off: nothing holds, and nothing is written on GitHub, not even a dismissal. The Rust
  // dismissed MergeLoop's request for changes there: this differs on purpose.
  it.effect("holdsAndWritesNothingWithTheReviewOff", () =>
    run(
      Effect.gen(function* () {
        const g = yield* gateWith(fixed(off), false);
        const r = yield* ask(g, {}, [[1, "h1"]], [layer(1, { ours: "CHANGES_REQUESTED" })]);
        expect(r.held).toEqual(Option.none());
        expect(writes).toEqual([]);
      }),
    ),
  );

  // No sandbox here: a repo with the review on gets the refusal it gets today, and nothing else.
  it.effect("refusesWithTheReviewOnAndNoSandbox", () =>
    run(
      Effect.gen(function* () {
        const g = yield* gateWith(fixed(on), false);
        const r = yield* Effect.result(ask(g, {}, [[1, "h1"]], [layer(1)]));
        expect(r._tag === "Failure" && r.failure._tag).toBe("NotPorted");
        expect(yield* (yield* Store.ReviewStore).latestReview(pr(1))).toEqual(Option.none());
        expect(writes).toEqual([]);
      }),
    ),
  );

  it.effect("startsAReviewWithASandboxThroughTheStep", () =>
    run(
      Effect.gen(function* () {
        const g = yield* gateWith(fixed(on));
        const r = yield* ask(g, { diffIds: { "main..h1": "d1" } }, [[1, "h1"]], [layer(1)]);
        expect(r.held).toEqual(Option.some({ kind: "reviewing" }));
        const row = Option.getOrThrow(yield* (yield* Store.ReviewStore).latestReview(pr(1)));
        expect([row.headSha, row.diffId, Date.parse(row.createdAt)]).toEqual([
          "h1",
          Option.some("d1"),
          NOW,
        ]);
        expect(writes).toEqual([]);
      }),
    ),
  );

  it.effect("handsItsEventsToTheStep", () =>
    run(
      Effect.gen(function* () {
        yield* approvedAt(1, "h1", Option.some("d1"));
        const g = yield* gateWith(fixed(on));
        const r = yield* ask(g, { diffIds: { "main..h2": "d1" } }, [[1, "h2"]], [layer(1)]);
        expect(r.held).toEqual(Option.none());
        expect(r.events).toEqual([
          [1, "review-carried", "its changes are those of the head it approved"],
        ]);
      }),
    ),
  );

  it.effect("readsTheBottomLayerFromTheTrunkItIsGiven", () =>
    run(
      Effect.gen(function* () {
        yield* approvedAt(1, "h1", Option.some("d1"), "release");
        const g = yield* gateWith(fixed(on));
        const r = yield* ask(g, { diffIds: { "release..h2": "d1" } }, [[1, "h2"]], [layer(1)], {
          trunk: "release",
        });
        expect(r.held).toEqual(Option.none());
      }),
    ),
  );

  it.effect("namesTheLayerThatHoldsAStack", () =>
    run(
      Effect.gen(function* () {
        yield* approvedAt(1, "h1");
        const g = yield* gateWith(fixed(on));
        const r = yield* ask(
          g,
          {},
          [
            [1, "h1"],
            [2, "h2"],
          ],
          [layer(1), layer(2)],
          { stacked: true },
        );
        expect(r.held).toEqual(
          Option.some({ kind: "layer", number: 2, hold: { kind: "reviewing" } }),
        );
      }),
    ),
  );

  it.effect("waitsWhereTheReviewSettingsCannotBeRead", () =>
    run(
      Effect.gen(function* () {
        const g = yield* gateWith(() => Effect.fail(new ReviewUnavailable({ reason: "D1" })));
        const r = yield* Effect.result(ask(g, {}, [[1, "h1"]], [layer(1)]));
        expect(r._tag === "Failure" && r.failure._tag).toBe("ReviewUnavailable");
      }),
    ),
  );

  it.effect("waitsWhereItsReviewsCannotBeRead", () =>
    Effect.gen(function* () {
      const broken = Layer.succeed(Store.ReviewStore, {
        latestReview: () => Effect.fail(new Store.StoreError({ message: "SQLite is gone" })),
      } as unknown as Store.ReviewStore["Service"]);
      const g = yield* gateWith(fixed(on)).pipe(Effect.provide(broken));
      const r = yield* Effect.result(ask(g, {}, [[1, "h1"]], [layer(1)]));
      expect(r._tag === "Failure" && r.failure._tag).toBe("ReviewUnavailable");
      expect(r._tag === "Failure" && r.failure.message).toContain("SQLite is gone");
    }),
  );
});

describe("what the gate shows on GitHub", () => {
  it.effect("approvesEachLayerItLetsThroughAtItsHead", () =>
    run(
      Effect.gen(function* () {
        yield* approvedAt(1, "abcdef0123");
        yield* approvedAt(2, "123");
        const g = yield* gateWith(fixed(on));
        yield* ask(
          g,
          {},
          [
            [1, "abcdef0123"],
            [2, "123"],
          ],
          [layer(1), layer(2)],
        );
        expect(writes).toEqual([
          ["approve", 1, "abcdef0123", approveBody("abcdef0")],
          ["approve", 2, "123", approveBody("123")],
        ]);
      }),
    ),
  );

  // Never one it opened, which GitHub won't let it approve; nor one whose approval of its own
  // stands. A person's approval is theirs: MergeLoop's is still given.
  it.effect("approvesNeitherItsOwnPrNorOneItApproved", () =>
    run(
      Effect.gen(function* () {
        for (const n of [1, 2, 3, 4]) yield* approvedAt(n, `h${n}`);
        const g = yield* gateWith(fixed(on));
        yield* ask(
          g,
          {},
          [
            [1, "h1"],
            [2, "h2"],
            [4, "h4"],
          ],
          [
            layer(3),
            layer(1, { authored: true }),
            layer(2, { ours: "APPROVED" }),
            layer(4, { theirs: "APPROVED" }),
          ],
        );
        // #3 has no head among them: none is approved for it, and the next still is.
        expect(writes).toEqual([["approve", 4, "h4", approveBody("h4")]]);
      }),
    ),
  );

  // Its own request for changes is dismissed; a person's never is.
  it.effect("dismissesItsOwnRequestForChangesThenApproves", () =>
    run(
      Effect.gen(function* () {
        yield* approvedAt(1, "h1");
        yield* approvedAt(2, "h2");
        const g = yield* gateWith(fixed(on));
        yield* ask(
          g,
          {},
          [
            [1, "h1"],
            [2, "h2"],
          ],
          [layer(1, { ours: "CHANGES_REQUESTED" }), layer(2, { theirs: "CHANGES_REQUESTED" })],
        );
        expect(writes).toEqual([
          ["dismiss", 1, REVIEW_MARKS, DISMISSED],
          ["approve", 1, "h1", approveBody("h1")],
          ["approve", 2, "h2", approveBody("h2")],
        ]);
      }),
    ),
  );

  // Nothing is shown for a unit the review holds.
  it.effect("writesNothingOnGitHubForAUnitItHolds", () =>
    run(
      Effect.gen(function* () {
        const g = yield* gateWith(fixed(on));
        const r = yield* ask(g, {}, [[1, "h1"]], [layer(1, { ours: "CHANGES_REQUESTED" })]);
        expect(r.held).toEqual(Option.some({ kind: "reviewing" }));
        expect(writes).toEqual([]);
      }),
    ),
  );

  // One answer decides the hold and what GitHub is shown: the settings are read once per ask,
  // and settings that change after it cannot approve what it did not review.
  it.effect("decidesTheHoldAndTheApprovalFromOneReadOfTheSettings", () =>
    run(
      Effect.gen(function* () {
        let reads = 0;
        let enabled = false;
        const g = yield* gateWith(() =>
          Effect.sync(() => {
            reads += 1;
            const now = { ...on, enabled };
            enabled = true;
            return now;
          }),
        );
        const r = yield* ask(g, {}, [[1, "h1"]], [layer(1, { ours: "CHANGES_REQUESTED" })]);
        expect(r.held).toEqual(Option.none());
        expect(reads).toBe(1);
        expect(writes).toEqual([]);
        expect(yield* (yield* Store.ReviewStore).latestReview(pr(1))).toEqual(Option.none());
      }),
    ),
  );

  // One GitHub refuses stays: GitHub turns the merge down, saying why. The others go on.
  it.effect("goesOnPastWhatGitHubRefuses", () =>
    run(
      Effect.gen(function* () {
        yield* approvedAt(1, "h1");
        yield* approvedAt(2, "h2");
        const g = yield* gateWith(fixed(on));
        yield* ask(
          g,
          { refusing: ["approve", "dismiss"] },
          [
            [1, "h1"],
            [2, "h2"],
          ],
          [layer(1, { ours: "CHANGES_REQUESTED" }), layer(2, { ours: "CHANGES_REQUESTED" })],
        );
        expect(writes).toEqual([
          ["dismiss", 2, REVIEW_MARKS, DISMISSED],
          ["approve", 2, "h2", approveBody("h2")],
        ]);
      }),
    ),
  );

  // GitHub's rate limit is the loop's: it reaches the step that asked.
  for (const call of ["approve", "dismiss"] as const) {
    it.effect(`leavesARateLimitOn${call}ToTheLoop`, () =>
      run(
        Effect.gen(function* () {
          yield* approvedAt(1, "h1");
          const g = yield* gateWith(fixed(on));
          const r = yield* Effect.result(
            ask(g, { limited: [call] }, [[1, "h1"]], [layer(1, { ours: "CHANGES_REQUESTED" })]),
          );
          expect(r._tag === "Failure" && r.failure._tag).toBe("GitHubRateLimited");
        }),
      ),
    );
  }
});

describe("what GitHub is shown, and when", () => {
  // A carry is a row yet to commit: GitHub sees nothing of it before the step commits it.
  it.effect("showsACarriedApprovalOnlyOnceItsStepCommitted", () =>
    run(
      Effect.gen(function* () {
        yield* approvedAt(1, "h1", Option.some("d1"));
        const g = yield* gateWith(fixed(on));
        const r = yield* ask(g, { diffIds: { "main..h2": "d1" } }, [[1, "h2"]], [layer(1)]);
        expect(r.before).toEqual([]);
        expect(writes).toEqual([["approve", 1, "h2", approveBody("h2")]]);
      }),
    ),
  );

  // The failure points of an approval, each with what it leaves and what the next ask does.
  // The step fails before it commits: neither the row nor anything on GitHub.
  it.effect("showsNothingForAStepThatFailed", () =>
    run(
      Effect.gen(function* () {
        yield* approvedAt(1, "h1", Option.some("d1"));
        const g = yield* gateWith(fixed(on));
        yield* ask(g, { diffIds: { "main..h2": "d1" } }, [[1, "h2"]], [layer(1)], {
          commit: false,
        });
        expect(writes).toEqual([]);
        const latest = Option.getOrThrow(yield* (yield* Store.ReviewStore).latestReview(pr(1)));
        expect(latest.headSha).toBe("h1");
      }),
    ),
  );

  // Cut short after the commit, before GitHub was written: the row holds, and the next step
  // shows it once it commits, as any other.
  it.effect("showsAKeptApprovalWithTheNextStepWhenTheWriteWasCutShort", () =>
    run(
      Effect.gen(function* () {
        yield* approvedAt(1, "h1", Option.some("d1"));
        const g = yield* gateWith(fixed(on));
        const hub = { diffIds: { "main..h2": "d1" } };
        yield* ask(g, hub, [[1, "h2"]], [layer(1)], { after: false });
        expect(writes).toEqual([]);
        const next = yield* ask(g, hub, [[1, "h2"]], [layer(1)]);
        expect(next.before).toEqual([]);
        expect(writes).toEqual([["approve", 1, "h2", approveBody("h2")]]);
      }),
    ),
  );

  // GitHub refuses the write after the commit: it is logged, and the next ask makes it again.
  it.effect("showsTheApprovalAgainAtTheNextAskWhenGitHubRefusedIt", () =>
    run(
      Effect.gen(function* () {
        yield* approvedAt(1, "h1", Option.some("d1"));
        const g = yield* gateWith(fixed(on));
        const ids = { "main..h2": "d1" };
        yield* ask(g, { diffIds: ids, refusing: ["approve"] }, [[1, "h2"]], [layer(1)]);
        expect(writes).toEqual([]);
        yield* ask(g, { diffIds: ids }, [[1, "h2"]], [layer(1)]);
        expect(writes).toEqual([["approve", 1, "h2", approveBody("h2")]]);
      }),
    ),
  );

  // The author resolved what was sent back, but the step failed: nothing is dismissed or approved
  // on GitHub, and a thread opened before the next ask holds the PR, as the store does.
  it.effect("showsNothingOfAResolutionWhoseStepFailed", () =>
    run(
      Effect.gen(function* () {
        const store = yield* Store.ReviewStore;
        yield* store.startReview(pr(1), "h1", "main", Option.none(), Option.none(), NOW - 10_000);
        const c = Option.getOrThrow(yield* store.claimReview(600_000, NOW - 9_000));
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
        yield* store.finishReview(
          c.id,
          c.claim,
          {
            status: "changes",
            error: Option.none(),
            refused: false,
            ranOut: Option.none(),
            summary: "s",
            findings: [finding],
            asked: [],
          },
          NOW - 8_000,
        );
        const g = yield* gateWith(fixed(on));
        const ours = layer(1, { ours: "CHANGES_REQUESTED" });
        const r = yield* ask(g, {}, [[1, "h1"]], [ours], { commit: false });
        expect(r.held).toEqual(Option.none());
        expect(writes).toEqual([]);
        const latest = Option.getOrThrow(yield* store.latestReview(pr(1)));
        expect(latest.status).toBe("changes");
      }),
    ),
  );

  // A carry the step then refuses its PR for: what GitHub would be shown of it after the commit
  // is filed under the PR, so the refusal withholds it.
  it.effect("showsGitHubNothingOfACarryWhosePrTheStepRefused", () =>
    run(
      Effect.gen(function* () {
        yield* approvedAt(1, "h1", Option.some("d1"));
        const g = yield* gateWith(fixed(on));
        const ids = { "main..h2": "d1" };
        const r = yield* ask(g, { diffIds: ids }, [[1, "h2"]], [layer(1)], { dropped: [1] });
        expect(r.held).toEqual(Option.none());
        expect(writes).toEqual([]);
      }),
    ),
  );

  // Two asks of one step show GitHub one approval.
  it.effect("showsOneApprovalForTwoAsksOfOneStep", () =>
    run(
      Effect.gen(function* () {
        yield* approvedAt(1, "h1");
        const g = yield* gateWith(fixed(on));
        const decided = stepShared();
        yield* ask(g, {}, [[1, "h1"]], [layer(1)], { decided });
        yield* ask(g, {}, [[1, "h1"]], [layer(1)], { decided });
        expect(writes).toEqual([]);
        yield* commitStep(decided, {});
        expect(writes).toEqual([["approve", 1, "h1", approveBody("h1")]]);
      }),
    ),
  );

  // Two PRs at one commit in one step: each is shown its own approval.
  it.effect("showsEachPrAtOneCommitItsApproval", () =>
    run(
      Effect.gen(function* () {
        yield* approvedAt(1, "h");
        yield* approvedAt(2, "h");
        const g = yield* gateWith(fixed(on));
        const decided = stepShared();
        yield* ask(g, {}, [[1, "h"]], [layer(1)], { decided });
        yield* ask(g, {}, [[2, "h"]], [layer(2)], { decided });
        yield* commitStep(decided, {});
        expect(writes).toEqual([
          ["approve", 1, "h", approveBody("h")],
          ["approve", 2, "h", approveBody("h")],
        ]);
      }),
    ),
  );

  // A PR seen at two heads in one step: GitHub is shown the last, the step's last word on it.
  it.effect("showsTheLastHeadOfAPrInOneStepItsApproval", () =>
    run(
      Effect.gen(function* () {
        yield* approvedAt(1, "h1");
        yield* approvedAt(1, "h2");
        const g = yield* gateWith(fixed(on));
        const decided = stepShared();
        yield* ask(g, {}, [[1, "h1"]], [layer(1)], { decided });
        yield* ask(g, {}, [[1, "h2"]], [layer(1)], { decided });
        yield* commitStep(decided, {});
        expect(writes).toEqual([["approve", 1, "h2", approveBody("h2")]]);
      }),
    ),
  );
});
