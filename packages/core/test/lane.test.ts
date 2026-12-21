import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Hold from "../src/hold.ts";
import * as L from "../src/lane.ts";
import type { PrNumber } from "../src/pr.ts";
import type { ReviewStatus } from "../src/reviewStatus.ts";

const toJson = (lane: L.Lane): string => JSON.stringify(Schema.encodeSync(L.Lane)(lane));
const fromJson = (json: string): L.Lane => Schema.decodeUnknownSync(L.Lane)(JSON.parse(json));
const stateFromJson = (json: string): L.EntryState =>
  Schema.decodeUnknownSync(L.EntryState)(JSON.parse(json));
const stateToJson = (state: L.EntryState): string =>
  JSON.stringify(Schema.encodeSync(L.EntryState)(state));

const c = (number: PrNumber, overrides: Partial<L.Candidate> = {}): L.Candidate => ({
  number,
  priority: false,
  hold: Option.none(),
  summary: L.emptyPrSummary,
  layers: [],
  pin: Option.none(),
  labeled: [],
  ...overrides,
});

const held = (hold: Hold.Hold): L.EntryState => ({ kind: "held", hold });
/** A review of `status` made for `main`, the lane's branch in these tests. */
const ofMain = (status: ReviewStatus) => ({ status, trunk: Option.some("main") });
const draft: Hold.Hold = { kind: "draft" };

/** Rust's `lane.sync(..)` on a `let mut lane`, dropping the changes. */
const synced = (lane: L.Lane, candidates: ReadonlyArray<L.Candidate>): L.Lane =>
  L.sync(lane, candidates)[0];

const lane = (numbers: ReadonlyArray<PrNumber>): L.Lane =>
  synced(
    L.emptyLane,
    numbers.map((n) => c(n)),
  );

const entry = (number: PrNumber, state: L.EntryState, layers: ReadonlyArray<PrNumber> = []) => ({
  number,
  priority: false,
  state,
  summary: L.emptyPrSummary,
  layers,
  heads: [],
  recheck: Option.none(),
  gaveUp: Option.none(),
  labeled: [],
});

describe("lane", () => {
  it("aForkPrJoinsWithItsPinAndTakesTheHeadsTheQueuePublishes", () => {
    let l = synced(L.emptyLane, [c(1, { pin: Option.some("labeled"), labeled: [] })]);
    l = L.accept(l, 1, "rebased");
    expect(l.entries[0]?.heads).toEqual(["labeled", "rebased"]);
    // A later sync keeps them.
    l = synced(l, [c(1)]);
    expect(l.entries[0]?.heads).toEqual(["labeled", "rebased"]);
  });

  it("newPrsGoToTheBackAndKeepTheirPlace", () => {
    let l = synced(L.emptyLane, [c(2), c(1)]);
    l = synced(l, [c(1), c(2), c(3)]);
    expect(l.entries.map((e) => e.number)).toEqual([2, 1, 3]);
  });

  it("priorityGoesFirst", () => {
    const l = synced(L.emptyLane, [c(1), c(2, { priority: true })]);
    expect(L.next(l, 1)).toEqual([2]);
  });

  it("serialWhileActive", () => {
    let l = synced(L.emptyLane, [c(1), c(2)]);
    l = L.activate(l, 1);
    expect(L.next(l, 8)).toEqual([]);
  });

  it("heldPrsAreSkippedAndComeBackWhenEligible", () => {
    let l = synced(L.emptyLane, [c(1, { hold: Option.some(draft) }), c(2)]);
    expect(L.next(l, 1)).toEqual([2]);
    const [after, changes] = L.sync(l, [c(1), c(2)]);
    l = after;
    expect(changes).toEqual([{ kind: "released", number: 1 }]);
    expect(L.next(l, 1)).toEqual([1]);
  });

  it("goingOnHoldIsReportedOncePerReason", () => {
    let l = L.emptyLane;
    const heldBy = (reason: Hold.Hold) => c(1, { hold: Option.some(reason) });
    const report = (reason: Hold.Hold): L.LaneChange => ({ kind: "held", number: 1, reason });
    let changes: ReadonlyArray<L.LaneChange>;
    [l, changes] = L.sync(l, [heldBy(draft)]);
    expect(changes).toEqual([{ kind: "enqueued", number: 1 }, report(draft)]);
    [l, changes] = L.sync(l, [heldBy(draft)]);
    expect(changes).toEqual([]);
    [l, changes] = L.sync(l, [heldBy({ kind: "review_required" })]);
    expect(changes).toEqual([report({ kind: "review_required" })]);
  });

  it("aHoldSavedAsTextWaitsUntilTheNextSyncHoldsItAgain", () => {
    const saved = `{"entries":[{"number":1,"priority":false,"state":{"Held":"the PR is a draft"}}]}`;
    const loaded = fromJson(saved);
    expect(loaded.entries[0]?.state).toEqual({ kind: "waiting" });
    const [l, changes] = L.sync(loaded, [c(1, { hold: Option.some(draft) })]);
    expect(changes).toEqual([{ kind: "held", number: 1, reason: draft }]);
    const again = fromJson(toJson(l));
    expect(again.entries[0]?.state).toEqual(held(draft));
  });

  it("unlabelingTheActivePrReportsIt", () => {
    let l = synced(L.emptyLane, [c(1), c(2)]);
    l = L.activate(l, 1);
    const [after, changes] = L.sync(l, [c(2)]);
    expect(changes).toEqual([{ kind: "dequeued", number: 1, wasActive: true }]);
    expect(L.next(after, 1)).toEqual([2]);
  });

  it("syncDoesNotResetTheActivePr", () => {
    let l = synced(L.emptyLane, [c(1)]);
    l = L.activate(l, 1);
    l = synced(l, [c(1, { hold: Option.some({ kind: "review_required" }) })]);
    expect(L.active(l)).toEqual([1]);
  });

  it("aBatchTakesPriorityPrsFirstThenByPlace", () => {
    let l = lane([1, 2, 3]);
    l = synced(l, [c(1), c(2), c(3), c(4, { priority: true })]);
    expect(L.next(l, 3)).toEqual([4, 1, 2]);
  });

  it("aFailedBatchBisectsDownToOnePr", () => {
    let l = lane([1, 2, 3, 4, 5, 6]);
    l = L.batchFailed(l, [1, 2, 3, 4]);
    expect(L.next(l, 8)).toEqual([1, 2]);

    // The first half passed and merged: the rest of the suspects, still two at a time.
    l = L.remove(l, 1);
    l = L.remove(l, 2);
    expect(L.next(l, 8)).toEqual([3, 4]);

    l = L.batchFailed(l, [3, 4]);
    expect(L.next(l, 8)).toEqual([3]);
    l = L.remove(l, 3);
    expect(L.next(l, 8)).toEqual([4]);

    // 4 alone failed: it broke the batch, and full batches resume.
    l = L.eject(l, 4);
    expect(l.bisect).toEqual(Option.none());
    expect(L.next(l, 8)).toEqual([5, 6]);
  });

  it("theSearchEndsWhenTheCulpritIsEjected", () => {
    let l = lane([1, 2, 3]);
    l = L.batchFailed(l, [1, 2]);
    l = L.batchFailed(l, [1]);
    l = L.eject(l, 1);
    expect(L.next(l, 8)).toEqual([2, 3]);
  });

  it("suspectsOnHoldDoNotStallTheLane", () => {
    let l = lane([1, 2, 3]);
    l = L.batchFailed(l, [1, 2]);
    l = synced(l, [c(1, { hold: Option.some(draft) }), c(2, { hold: Option.some(draft) }), c(3)]);
    expect(L.next(l, 8)).toEqual([3]);
  });

  it("suspectsThatLeaveTheQueueEndTheSearch", () => {
    let l = lane([1, 2, 3]);
    l = L.batchFailed(l, [1, 2]);
    l = synced(l, [c(3)]);
    expect(l.bisect).toEqual(Option.none());
  });

  it("stoppingABatchPutsItsPrsBackInPlace", () => {
    let l = lane([1, 2, 3]);
    l = L.activate(l, 1);
    l = L.activate(l, 2);
    l = L.stop(l);
    expect(L.next(l, 8)).toEqual([1, 2, 3]);
  });

  it("aReviewHoldShowsTheReviewsAsTheyAreNow", () => {
    const on = (number: PrNumber, hold: Hold.Hold): L.EntryState =>
      held({ kind: "layer", number, hold });
    const reviewAsks: Hold.Hold = { kind: "review_asks" };
    const reviewChanges: Hold.Hold = { kind: "review_changes" };
    const reviewing: Hold.Hold = { kind: "reviewing" };
    const threads = (count: number): Hold.Hold => ({ kind: "unresolved_threads", count });
    const waiting: L.EntryState = { kind: "waiting" };
    // Each case: the saved state, the newest review's status of each PR (#9 alone, or the stack
    // #7 then #8), and the state shown.
    const cases: ReadonlyArray<
      readonly [L.EntryState, ReadonlyArray<readonly [PrNumber, ReviewStatus]>, L.EntryState]
    > = [
      // A review that has cleared leaves the saved hold until the next tick.
      [held(reviewAsks), [[9, "approved"]], held(reviewAsks)],
      // The thread count is the tick's to recount.
      [held(threads(1)), [[9, "approved"]], held(threads(1))],
      [held(reviewAsks), [[9, "changes"]], held(reviewChanges)],
      [held(reviewing), [[9, "asks"]], held(reviewAsks)],
      [held(reviewAsks), [[9, "asks"]], held(reviewAsks)],
      // Gates other than the review's are the tick's to change.
      [held(draft), [[9, "running"]], held(draft)],
      [held({ kind: "review_required" }), [[9, "asks"]], held({ kind: "review_required" })],
      [waiting, [[9, "asks"]], waiting],
      // A stack: the first layer, bottom to top, whose review holds it.
      [on(7, reviewAsks), [[7, "changes"]], on(7, reviewChanges)],
      [
        on(7, reviewAsks),
        [
          [7, "approved"],
          [8, "asks"],
        ],
        on(8, reviewAsks),
      ],
      [on(7, reviewAsks), [[7, "approved"]], on(8, reviewing)],
      [
        on(8, reviewAsks),
        [
          [7, "approved"],
          [8, "approved"],
        ],
        on(8, reviewAsks),
      ],
      [
        on(7, threads(2)),
        [
          [7, "approved"],
          [8, "approved"],
        ],
        on(7, threads(2)),
      ],
    ];
    for (const [state, statuses, shown] of cases) {
      const stacked = state.kind === "held" && state.hold.kind === "layer";
      const e = entry(stacked ? 8 : 9, state, stacked ? [7, 8] : []);
      const status = (n: PrNumber) =>
        Option.fromNullishOr(statuses.find(([m]) => m === n)).pipe(
          Option.map(([, s]) => ofMain(s)),
        );
      expect(
        L.withReview(e, "main", status).state,
        `${JSON.stringify(state)} with ${statuses}`,
      ).toEqual(shown);
    }
  });

  // Not in the Rust suite: a full lane, byte for byte as serde_json writes it.
  it("roundTripsAFullLaneAsSerdeWritesIt", () => {
    const person = (login: string) => ({
      login,
      avatarUrl: `https://avatars.example/${login}`,
      bot: false,
    });
    const lane: L.Lane = {
      entries: [
        {
          number: 12,
          priority: false,
          state: { kind: "active" },
          summary: {
            title: "Fix the thing",
            url: "https://github.com/o/r/pull/12",
            author: Option.some(person("ada")),
            createdAt: "2026-12-01T10:00:00Z",
            headRef: "fix",
            fork: false,
            additions: 10,
            deletions: 2,
            changedFiles: 3,
            reviewDecision: Option.some("APPROVED"),
            reviews: [{ reviewer: person("bob"), state: "APPROVED" }],
            requested: [],
            checks: Option.some("SUCCESS"),
            fixes: 1,
            fixBudget: 3,
            stack: [],
          },
          layers: [],
          heads: [],
          recheck: Option.none(),
          gaveUp: Option.none(),
          labeled: [],
        },
        {
          number: 15,
          priority: true,
          state: held({ kind: "layer", number: 14, hold: { kind: "review_asks" } }),
          summary: {
            ...L.emptyPrSummary,
            title: "Stack",
            author: Option.some({ ...person("mergeloop[bot]"), bot: true }),
            requested: [person("cy")],
            stack: [
              {
                number: 14,
                title: "Base",
                url: "https://github.com/o/r/pull/14",
                headRef: "base",
                author: Option.none(),
                additions: 1,
                deletions: 0,
                checks: Option.some("PENDING"),
              },
            ],
          },
          layers: [14, 15],
          heads: [],
          recheck: Option.some(["abc", ["ci", "lint"]]),
          gaveUp: Option.none(),
          labeled: [15],
        },
        {
          number: 20,
          priority: false,
          state: { kind: "waiting" },
          summary: { ...L.emptyPrSummary, fork: true },
          layers: [],
          heads: ["pinned", "rebased"],
          recheck: Option.none(),
          gaveUp: Option.none(),
          labeled: [],
        },
      ],
      bisect: Option.some({ suspects: [12, 20], limit: 1 }),
      batchBranch: Option.some("batch/main"),
      batchPr: Option.some(99),
      batchBuilt: Option.some({
        trunkSha: "t0",
        steps: [
          { number: 12, headSha: "h12", sha: "m1", tree: "tr1", layers: [] },
          {
            number: 15,
            headSha: "h15",
            sha: "m2",
            tree: "tr2",
            layers: [
              { number: 14, headSha: "h14" },
              { number: 15, headSha: "h15" },
            ],
          },
        ],
        labels: ["a", "b"],
      }),
      merging: Option.some({ number: 15, prs: [14, 15], top: 15, head: "h15" }),
    };
    const json =
      `{"entries":[` +
      `{"number":12,"priority":false,"state":"Active","summary":{"title":"Fix the thing","url":"https://github.com/o/r/pull/12","author":{"login":"ada","avatar_url":"https://avatars.example/ada","bot":false},"created_at":"2026-12-01T10:00:00Z","head_ref":"fix","fork":false,"additions":10,"deletions":2,"changed_files":3,"review_decision":"APPROVED","reviews":[{"reviewer":{"login":"bob","avatar_url":"https://avatars.example/bob","bot":false},"state":"APPROVED"}],"requested":[],"checks":"SUCCESS","fixes":1,"fix_budget":3},"layers":[],"heads":[],"recheck":null,"labeled":[]},` +
      `{"number":15,"priority":true,"state":{"Held":{"kind":"layer","number":14,"hold":{"kind":"review_asks"}}},"summary":{"title":"Stack","url":"","author":{"login":"mergeloop[bot]","avatar_url":"https://avatars.example/mergeloop[bot]","bot":true},"created_at":"","head_ref":"","fork":false,"additions":0,"deletions":0,"changed_files":0,"review_decision":null,"reviews":[],"requested":[{"login":"cy","avatar_url":"https://avatars.example/cy","bot":false}],"checks":null,"fixes":0,"fix_budget":0,"stack":[{"number":14,"title":"Base","url":"https://github.com/o/r/pull/14","head_ref":"base","author":null,"additions":1,"deletions":0,"checks":"PENDING"}]},"layers":[14,15],"heads":[],"recheck":["abc",["ci","lint"]],"labeled":[15]},` +
      `{"number":20,"priority":false,"state":"Waiting","summary":{"title":"","url":"","author":null,"created_at":"","head_ref":"","fork":true,"additions":0,"deletions":0,"changed_files":0,"review_decision":null,"reviews":[],"requested":[],"checks":null,"fixes":0,"fix_budget":0},"layers":[],"heads":["pinned","rebased"],"recheck":null,"labeled":[]}` +
      `],"bisect":{"suspects":[12,20],"limit":1},"batch_branch":"batch/main","batch_pr":99,` +
      `"batch_built":{"trunk_sha":"t0","steps":[{"number":12,"head_sha":"h12","sha":"m1","tree":"tr1","layers":[]},{"number":15,"head_sha":"h15","sha":"m2","tree":"tr2","layers":[{"number":14,"head_sha":"h14"},{"number":15,"head_sha":"h15"}]}],"labels":["a","b"]},` +
      `"merging":{"number":15,"prs":[14,15],"top":15,"head":"h15"}}`;
    expect(toJson(lane)).toBe(json);
    expect(fromJson(json)).toEqual(lane);
    expect(toJson(L.emptyLane)).toBe(
      `{"entries":[],"bisect":null,"batch_branch":null,"batch_pr":null,"batch_built":null,"merging":null}`,
    );
  });

  // Not in the Rust suite: the forms of older lanes, and what serde's defaults fill in.
  it("decodesLegacyAndDefaultedForms", () => {
    // Only `entries` is required of a lane, and only number, priority and state of an entry.
    const minimal = fromJson(`{"entries":[{"number":1,"priority":true,"state":"Waiting"}]}`);
    expect(minimal).toEqual({
      ...L.emptyLane,
      entries: [{ ...entry(1, { kind: "waiting" }), priority: true }],
    });
    expect(toJson(minimal)).toBe(
      `{"entries":[{"number":1,"priority":true,"state":"Waiting","summary":{"title":"","url":"","author":null,"created_at":"","head_ref":"","fork":false,"additions":0,"deletions":0,"changed_files":0,"review_decision":null,"reviews":[],"requested":[],"checks":null,"fixes":0,"fix_budget":0},"layers":[],"heads":[],"recheck":null,"labeled":[]}],"bisect":null,"batch_branch":null,"batch_pr":null,"batch_built":null,"merging":null}`,
    );
    // A summary of an older lane: no fork, fixes, budget or stack; options left out; a person
    // without `bot`.
    const summary = Schema.decodeUnknownSync(L.PrSummary)(
      JSON.parse(
        `{"title":"t","url":"u","created_at":"c","head_ref":"h","additions":1,"deletions":2,"changed_files":3,"reviews":[],"requested":[{"login":"a","avatar_url":"v"}]}`,
      ),
    );
    expect(summary).toEqual({
      ...L.emptyPrSummary,
      title: "t",
      url: "u",
      createdAt: "c",
      headRef: "h",
      additions: 1,
      deletions: 2,
      changedFiles: 3,
      requested: [{ login: "a", avatarUrl: "v", bot: false }],
    });
    // A batch saved before steps had layers and batches had labels.
    const built = Schema.decodeUnknownSync(L.BuiltBatch)(
      JSON.parse(`{"trunk_sha":"t","steps":[{"number":1,"head_sha":"h","sha":"s","tree":"r"}]}`),
    );
    expect(built).toEqual({
      trunkSha: "t",
      steps: [{ number: 1, headSha: "h", sha: "s", tree: "r", layers: [] }],
      labels: [],
    });
    // A hold of its own legacy form, inside a saved state.
    expect(stateFromJson(`{"Held":{"kind":"prep_checks"}}`)).toEqual(
      held({ kind: "prep_checks", waiting: [] }),
    );
    // Unknown fields are ignored.
    expect(fromJson(`{"entries":[],"x":1}`)).toEqual(L.emptyLane);
  });

  // Not in the Rust suite: `EntryState` as serde writes it, and every form `SavedState` reads.
  it("entryStateReadsWhatSavedStateReads", () => {
    expect(stateToJson({ kind: "waiting" })).toBe(`"Waiting"`);
    expect(stateToJson({ kind: "active" })).toBe(`"Active"`);
    expect(stateToJson(held(draft))).toBe(`{"Held":{"kind":"draft"}}`);
    expect(stateFromJson(`"Waiting"`)).toEqual({ kind: "waiting" });
    expect(stateFromJson(`"Active"`)).toEqual({ kind: "active" });
    // serde_json also reads a unit variant as a one-key object with `null`.
    expect(stateFromJson(`{"Waiting":null}`)).toEqual({ kind: "waiting" });
    expect(stateFromJson(`{"Active":null}`)).toEqual({ kind: "active" });
    // A hold of a kind this code does not know, as an older one reads a newer's: waiting, held
    // again by the next sync, never a failure.
    expect(stateFromJson(`{"Held":{"kind":"not_yet_a_hold","x":1}}`)).toEqual({ kind: "waiting" });
    // A `Held` whose value is no `Hold` is `SavedHold::Text`, whatever its JSON: waiting.
    for (const legacy of [`"the PR is a draft"`, `null`, `3`, `[]`, `{"kind":"nope"}`, `{}`]) {
      expect(stateFromJson(`{"Held":${legacy}}`)).toEqual({ kind: "waiting" });
    }
    // What serde refuses.
    for (const bad of [
      `"Held"`,
      `"waiting"`,
      `{"Waiting":1}`,
      `{"Active":{}}`,
      `{"Paused":null}`,
      `{}`,
      `{"Held":{"kind":"draft"},"Waiting":null}`,
      `null`,
      `1`,
    ]) {
      expect(() => stateFromJson(bad), bad).toThrow();
    }
  });

  // Not in the Rust suite: what serde refuses of a lane.
  it("refusesWhatSerdeRefuses", () => {
    const withEntry = (fields: string) =>
      `{"entries":[{"number":1,"priority":false,"state":"Waiting",${fields}}]}`;
    for (const bad of [
      `{}`,
      `{"entries":null}`,
      // `default` covers a missing key, not a null.
      withEntry(`"layers":null`),
      withEntry(`"heads":null`),
      withEntry(`"summary":null`),
      // The recheck is a pair.
      withEntry(`"recheck":["h"]`),
      withEntry(`"recheck":["h",[],1]`),
      withEntry(`"recheck":{"0":"h","1":[]}`),
      `{"entries":[],"bisect":{"suspects":[1]}}`,
      `{"entries":[],"bisect":{"suspects":[1],"limit":-1}}`,
      `{"entries":[],"batch_pr":1.5}`,
      `{"entries":[{"number":-1,"priority":false,"state":"Waiting"}]}`,
    ]) {
      expect(() => fromJson(bad), bad).toThrow();
    }
    // A null option is `None`, as serde reads it.
    expect(fromJson(withEntry(`"recheck":null`)).entries[0]?.recheck).toEqual(Option.none());
    const summary = (fields: string) =>
      Schema.decodeUnknownSync(L.PrSummary)(
        JSON.parse(
          `{"title":"","url":"","created_at":"","head_ref":"","additions":0,"deletions":0,"changed_files":0,"reviews":[],"requested":[]${fields}}`,
        ),
      );
    expect(() => summary(`,"fixes":4294967296`)).toThrow();
    expect(() => summary(`,"stack":null`)).toThrow();
    expect(() => summary(`,"fork":null`)).toThrow();
    // An empty stack written out reads back, and is left out again.
    expect(
      JSON.stringify(Schema.encodeSync(L.PrSummary)(summary(`,"stack":[]`))).includes("stack"),
    ).toBe(false);
  });

  // Not in the Rust suite: Rust's arithmetic and `Vec` semantics, pinned.
  it("halvesAsRustDoes", () => {
    const limit = (n: number) =>
      L.batchFailed(
        L.emptyLane,
        Array.from({ length: n }, (_, i) => i + 1),
      ).bisect.pipe(Option.map((b) => b.limit));
    // `(len / 2).max(1)`: integer division, never below one.
    expect([1, 2, 3, 4, 5, 9].map(limit)).toEqual([1, 1, 1, 2, 2, 4].map((n) => Option.some(n)));
    // Suspects keep the failed batch's order and duplicates.
    expect(L.batchFailed(L.emptyLane, [3, 1, 3]).bisect).toEqual(
      Option.some({ suspects: [3, 1, 3], limit: 1 }),
    );
    // No members start no search. On purpose not the Rust, which kept an empty bisect.
    let l = L.batchFailed(lane([1, 2]), []);
    expect(l.bisect).toEqual(Option.none());
    expect(L.next(l, 8)).toEqual([1, 2]);
    // A saved limit of 0 takes no suspects: the lane goes on as usual.
    l = { ...lane([1, 2]), bisect: Option.some({ suspects: [1], limit: 0 }) };
    expect(L.next(l, 8)).toEqual([1, 2]);
    // A bisect never takes more than `max`. On purpose not the Rust, which took its limit alone.
    l = L.batchFailed(lane([1, 2, 3, 4]), [1, 2, 3, 4]);
    expect(L.next(l, 8)).toEqual([1, 2]);
    expect(L.next(l, 1)).toEqual([1]);
    // `take(max)` with 0.
    expect(L.next(lane([1]), 0)).toEqual([]);
  });

  // Not in the Rust suite: the order `sync` reports in, and its handling of repeated numbers.
  it("syncReportsDequeuesFirstThenByCandidate", () => {
    let l = synced(L.emptyLane, [c(1), c(2, { hold: Option.some(draft) })]);
    l = L.activate(l, 1);
    const [after, changes] = L.sync(l, [c(3, { hold: Option.some(draft) }), c(2)]);
    expect(changes).toEqual([
      { kind: "dequeued", number: 1, wasActive: true },
      { kind: "enqueued", number: 3 },
      { kind: "held", number: 3, reason: draft },
      { kind: "released", number: 2 },
    ]);
    expect(after.entries.map((e) => e.number)).toEqual([2, 3]);
    // A number given twice joins once, and the second candidate updates it.
    const [twice, twiceChanges] = L.sync(L.emptyLane, [
      c(5),
      c(5, { priority: true, hold: Option.some(draft) }),
    ]);
    expect(twice.entries).toEqual([{ ...entry(5, held(draft)), priority: true }]);
    expect(twiceChanges).toEqual([
      { kind: "enqueued", number: 5 },
      { kind: "held", number: 5, reason: draft },
    ]);
    // The input lane is left as it was.
    expect(l.entries.map((e) => e.number)).toEqual([1, 2]);
    expect(L.isActive(l, 1)).toBe(true);
  });

  // Not in the Rust suite: the methods its tests do not reach.
  it("coversTheRestOfTheLane", () => {
    let l = lane([1, 2]);
    expect(L.recheck(l, 1)).toEqual(Option.none());
    l = L.setRecheck(l, 1, "h", ["ci"]);
    expect(L.recheck(l, 1)).toEqual(Option.some(["h", ["ci"]]));
    expect(L.recheck(l, 9)).toEqual(Option.none());
    l = L.hold(l, 2, draft);
    expect(l.entries[1]?.state).toEqual(held(draft));
    l = L.activate(l, 1);
    expect(L.isActive(l, 1)).toBe(true);
    expect(L.isActive(l, 2)).toBe(false);
    l = {
      ...l,
      batchBranch: Option.some("b"),
      batchPr: Option.some(3),
      batchBuilt: Option.some({ trunkSha: "t", steps: [], labels: [] }),
      merging: Option.some({ number: 1, prs: [1], top: 1, head: "h" }),
    };
    l = L.stop(l);
    expect(l.batchBranch).toEqual(Option.none());
    expect(l.batchPr).toEqual(Option.none());
    expect(l.batchBuilt).toEqual(Option.none());
    // `stop` leaves a pending merge, and held entries, as they are.
    expect(Option.isSome(l.merging)).toBe(true);
    expect(l.entries.map((e) => e.state.kind)).toEqual(["waiting", "held"]);
    // Changes to a number that is not in the lane change nothing.
    expect(L.activate(l, 9)).toBe(l);
    expect(L.accept(l, 9, "h")).toBe(l);
    // Only the first entry of a number changes, as Rust's `find`.
    const dup: L.Lane = { ...L.emptyLane, entries: [entry(1, held(draft)), entry(1, held(draft))] };
    expect(L.activate(dup, 1).entries.map((e) => e.state.kind)).toEqual(["active", "held"]);
    // `remove` and `eject` drop every entry of the number.
    expect(L.remove(dup, 1).entries).toEqual([]);
    expect(L.eject(dup, 1).entries).toEqual([]);
    // `remove` drops a suspect; `eject` ends the search; neither touches another bisect.
    const b = L.batchFailed(lane([1, 2, 3]), [1, 2]);
    expect(L.remove(b, 1).bisect).toEqual(Option.some({ suspects: [2], limit: 1 }));
    expect(L.eject(b, 1).bisect).toEqual(Option.none());
    expect(L.eject(b, 3).bisect).toEqual(b.bisect);
    expect(L.remove(b, 3).bisect).toEqual(b.bisect);
  });

  // Not in the Rust suite: `Entry::prs`, `EntryState::stage`, `LayerSummary::from`.
  it("coversEntriesAndStates", () => {
    expect(L.prs(entry(9, { kind: "waiting" }))).toEqual([9]);
    expect(L.prs(entry(8, { kind: "waiting" }, [7, 8]))).toEqual([7, 8]);
    const stageOf = (hold: Hold.Hold) => L.stage(held(hold));
    expect(L.stage({ kind: "waiting" })).toEqual(Option.some("lane"));
    expect(L.stage({ kind: "active" })).toEqual(Option.some("lane"));
    expect(stageOf({ kind: "prep_rebasing" })).toEqual(Option.some("rebase"));
    expect(stageOf({ kind: "prep_checks", waiting: [] })).toEqual(Option.some("checks"));
    expect(stageOf({ kind: "layer", number: 1, hold: { kind: "prep_fixing" } })).toEqual(
      Option.some("checks"),
    );
    expect(stageOf({ kind: "layer", number: 1, hold: { kind: "reviewing" } })).toEqual(
      Option.some("review"),
    );
    expect(stageOf({ kind: "unresolved_threads", count: 1 })).toEqual(Option.some("review"));
    expect(stageOf(draft)).toEqual(Option.none());
    expect(stageOf({ kind: "agent_unavailable", reason: "x" })).toEqual(Option.none());
    // A review-held entry's status runs only up to the first layer that holds.
    const asked: Array<PrNumber> = [];
    L.withReview(entry(8, held({ kind: "layer", number: 7, hold: draft }), [7, 8]), "main", (n) => {
      asked.push(n);
      return Option.none();
    });
    expect(asked).toEqual([]);
    L.withReview(entry(8, held({ kind: "reviewing" }), [7, 8]), "main", (n) => {
      asked.push(n);
      return Option.some(ofMain("approved"));
    });
    expect(asked).toEqual([7, 8]);
    L.withReview(entry(8, held({ kind: "reviewing" }), [7, 8]), "main", (n) => {
      asked.push(n);
      return Option.some(ofMain("asks"));
    });
    expect(asked).toEqual([7, 8, 7]);
    const pr: L.PrSummary = {
      ...L.emptyPrSummary,
      title: "t",
      url: "u",
      headRef: "h",
      additions: 4,
      deletions: 5,
      checks: Option.some("FAILURE"),
    };
    expect(L.layerSummary(3, pr)).toEqual({
      number: 3,
      title: "t",
      url: "u",
      headRef: "h",
      author: Option.none(),
      additions: 4,
      deletions: 5,
      checks: Option.some("FAILURE"),
    });
    expect(L.statesEqual(held(draft), held({ kind: "draft" }))).toBe(true);
    expect(L.statesEqual(held(draft), held({ kind: "review_required" }))).toBe(false);
    expect(L.statesEqual({ kind: "waiting" }, { kind: "active" })).toBe(false);
  });
});

describe("the agent's give-up on a PR's heads", () => {
  it("is kept with its entry, and the re-check's record clears it", () => {
    const gave = L.setGaveUp(lane([1]), 1, ["h1"], 0, ["ci"]);
    expect(L.gaveUp(gave, 1)).toEqual(Option.some({ heads: ["h1"], layer: 0, failed: ["ci"] }));
    expect(L.gaveUp(L.setRecheck(gave, 1, "h1-c", ["ci"]), 1)).toEqual(Option.none());
  });
});

// A review is of a PR on the branch it merges into: a review made for another branch than the
// lane's holds the entry as that, as the gate holds it, whichever hold the tick saved before.
describe("a review made for another branch than the lane's, in the view", () => {
  const RETARGETED: Hold.Hold = {
    kind: "review_retargeted",
    reviewed_for: "main",
    trunk: "release",
  };
  const reviews =
    (byPr: Record<number, readonly [ReviewStatus, string | undefined]>) => (n: PrNumber) =>
      Option.map(Option.fromNullishOr(byPr[n]), ([status, trunk]) => ({
        status,
        trunk: Option.fromNullishOr(trunk),
      }));

  it("holds a stack's layer as that once the layer below approved", () => {
    const e = entry(
      10 as PrNumber,
      held({ kind: "layer", number: 1 as PrNumber, hold: { kind: "reviewing" } }),
      [1 as PrNumber, 2 as PrNumber],
    );
    for (const status of ["changes", "asks", "failed", "approved", "pending"] as const)
      expect(
        L.withReview(e, "release", reviews({ 1: ["approved", "release"], 2: [status, "main"] }))
          .state,
        status,
      ).toEqual(held({ kind: "layer", number: 2 as PrNumber, hold: RETARGETED }));
  });

  it("holds a PR as that; stale, or its own branch's, or from before, by its status", () => {
    const e = entry(9 as PrNumber, held({ kind: "reviewing" }));
    expect(L.withReview(e, "release", reviews({ 9: ["changes", "main"] })).state).toEqual(
      held(RETARGETED),
    );
    expect(L.withReview(e, "release", reviews({ 9: ["stale", "main"] })).state).toEqual(
      held({ kind: "reviewing" }),
    );
    for (const trunk of ["release", undefined])
      expect(L.withReview(e, "release", reviews({ 9: ["changes", trunk] })).state).toEqual(
        held({ kind: "review_changes" }),
      );
  });
});

describe("a saved hold the gate alone lets go", () => {
  for (const own of [
    { kind: "review_unposted" },
    { kind: "review_retargeted", reviewed_for: "main", trunk: "release" },
  ] as const)
    it(`stays as the tick saved it, whatever the newest review says: ${own.kind}`, () => {
      for (const [state, layers] of [
        [{ kind: "held", hold: own }, []],
        [{ kind: "held", hold: { kind: "layer", number: 8, hold: own } }, [7, 8]],
      ] as const) {
        const e = entry(9 as PrNumber, state as L.EntryState, layers as ReadonlyArray<PrNumber>);
        for (const status of ["changes", "asks", "failed", "approved", "pending"] as const)
          expect(L.withReview(e, "main", () => Option.some(ofMain(status))).state, status).toEqual(
            state,
          );
      }
    });
});

describe("a pending merge's tested heads", () => {
  const encode = Schema.encodeSync(L.PendingMerge);
  const decode = Schema.decodeUnknownSync(L.PendingMerge);
  const merge = {
    number: 15 as PrNumber,
    prs: [14 as PrNumber, 15 as PrNumber],
    top: 15 as PrNumber,
    head: "h15",
  };

  it("a stack's, with every layer's head, encodes and decodes as itself", () => {
    const withHeads = { ...merge, heads: ["h14", "h15"] };
    const json = JSON.stringify(encode(withHeads));
    expect(json).toBe(`{"number":15,"prs":[14,15],"top":15,"head":"h15","heads":["h14","h15"]}`);
    expect(decode(JSON.parse(json))).toEqual(withHeads);
    const lane = { ...L.emptyLane, merging: Option.some(withHeads) };
    expect(fromJson(toJson(lane))).toEqual(lane);
  });

  it("one stored without heads reads as it was, with none", () => {
    const read = decode(JSON.parse(`{"number":15,"prs":[14,15],"top":15,"head":"h15"}`));
    expect(read).toEqual(merge);
    expect("heads" in read).toBe(false);
  });

  it("read by a schema that does not know the heads, loses only them", () => {
    const { heads: _, ...fields } = L.PendingMerge.fields;
    const before = Schema.decodeUnknownSync(Schema.Struct(fields));
    const json = `{"number":15,"prs":[14,15],"top":15,"head":"h15","heads":["h14","h15"],"waited":"14@h14 15@h15"}`;
    expect(before(JSON.parse(json))).toEqual({ ...merge, waited: "14@h14 15@h15" });
  });
});
