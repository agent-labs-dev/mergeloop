// What a PR's status reads of a repository's object (`objectRead`), over a real repo store: its
// lanes and the PRs' last exits from one transaction, and nothing of another repository's.
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import { Lane, type PrNumber } from "@mergeloop/core";
import * as Store from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Statement from "effect/sql/Statement";
import { TestClock } from "effect/testing";
import { REPO_ID } from "../src/Delivery.ts";
import { FAILING_AFTER, FAILURES } from "../src/Hosted.ts";
import {
  FAILING,
  objectEvents,
  objectNeed,
  objectRead,
  objectRetryForAuthor,
  objectReview,
} from "../src/RepoQueue.ts";

const stores = Store.layer.pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })));

const lane: Lane.Lane = {
  ...Lane.emptyLane,
  entries: [Schema.decodeUnknownSync(Lane.Entry)({ number: 4, priority: false, state: "Waiting" })],
};

describe("a repository object's read for a PR's status", () => {
  it.effect("is its lanes and the PRs' last exits, from one transaction", () =>
    Effect.gen(function* () {
      const store = yield* Store.RepoStore;
      yield* store.setMeta(REPO_ID, "42");
      yield* store.saveLane("main", lane);
      yield* store.recordExit("main", 8, "merged", "abc", Option.none(), Lane.emptyPrSummary, 1);
      const read = yield* store.transaction(objectRead(42, "o/r", [4, 8]));
      expect(read.lanes.map((l) => [l.repo, l.trunk, l.entries.map((e) => e.number)])).toEqual([
        ["o/r", "main", [4]],
      ]);
      expect(read.exits.map((e) => [e.pr, e.outcome, e.detail])).toEqual([[8, "merged", "abc"]]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("says of each lane that the queue keeps failing, when it does", () =>
    Effect.gen(function* () {
      const store = yield* Store.RepoStore;
      yield* store.setMeta(REPO_ID, "42");
      yield* store.saveLane("main", lane);
      const failure = Object.keys(FAILURES)[0] as keyof typeof FAILURES;
      yield* store.setMeta(FAILING, JSON.stringify({ since: 0, count: FAILING_AFTER, failure }));
      const read = yield* store.transaction(objectRead(42, "o/r", [4]));
      expect(read.lanes.map((l) => l.unavailable)).toEqual([
        `its queue keeps failing, ${FAILING_AFTER} times since 1970-01-01T00:00:00.000Z: ${FAILURES[failure]}`,
      ]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("of an object that never ran is no lane and no exit", () =>
    Effect.gen(function* () {
      const store = yield* Store.RepoStore;
      expect(yield* store.transaction(objectRead(42, "o/r", [4]))).toEqual({
        lanes: [],
        posting: [],
        exits: [],
      });
    }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "refuses a repository id that is not the object's own, as a delivery naming one is",
    () =>
      Effect.gen(function* () {
        const store = yield* Store.RepoStore;
        yield* store.setMeta(REPO_ID, "42");
        yield* store.saveLane("main", lane);
        const refused = yield* Effect.flip(store.transaction(objectRead(43, "o/r", [4])));
        expect(refused.message).toBe("the object holds repository 42, not 43");
      }).pipe(Effect.provide(stores)),
  );
});

describe("a repository object's events, as a status reads them", () => {
  it.effect("are its own, newest first, of a PR or of all, at most as many as asked", () =>
    Effect.gen(function* () {
      const store = yield* Store.RepoStore;
      yield* store.setMeta(REPO_ID, "42");
      yield* store.record(4 as PrNumber, "enqueued", "", 1);
      yield* store.record(5 as PrNumber, "enqueued", "", 2);
      yield* store.record(4 as PrNumber, "rebasing", "onto main", 3);
      const kinds = (pr: Option.Option<number>, limit: number) =>
        Effect.map(store.transaction(objectEvents(42, pr, limit)), (es) =>
          es.map((e) => `${e.pr} ${e.kind}`),
        );
      expect(yield* kinds(Option.none(), 10)).toEqual(["4 rebasing", "5 enqueued", "4 enqueued"]);
      expect(yield* kinds(Option.some(4), 1)).toEqual(["4 rebasing"]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("refuses a repository id that is not the object's own", () =>
    Effect.gen(function* () {
      const store = yield* Store.RepoStore;
      yield* store.setMeta(REPO_ID, "42");
      const refused = yield* Effect.flip(store.transaction(objectEvents(43, Option.none(), 10)));
      expect(refused.message).toBe("the object holds repository 42, not 43");
    }).pipe(Effect.provide(stores)),
  );
});

describe("a repository object's review of a PR, as the review's routes read it", () => {
  /** PR `pr`'s review of `head`, failed by the agent. */
  const failed = (head: string, now: number, pr = 7 as PrNumber) =>
    Effect.gen(function* () {
      const reviews = yield* Store.ReviewStore;
      const r = yield* reviews.startReview(pr, head, "main", Option.none(), Option.none(), now);
      const claimed = yield* reviews.claimReview(60_000, now);
      const claim = Option.getOrThrow(claimed).claim;
      yield* reviews.finishReview(
        r.id,
        claim,
        {
          status: "failed",
          error: Option.some("the agent crashed"),
          refused: false,
          ranOut: Option.none(),
          summary: "",
          findings: [],
          asked: [],
        },
        now,
      );
    });

  it.effect("is the newest, or the one of the head asked, and is run again within the bound", () =>
    Effect.gen(function* () {
      const store = yield* Store.RepoStore;
      yield* store.setMeta(REPO_ID, "42");
      expect(yield* store.transaction(objectReview(42, "o/r", 7, null))).toBeNull();
      yield* failed("a", 1);
      yield* failed("b", 2);
      const head = (r: { readonly view: { readonly head_sha: string } } | null) =>
        r?.view.head_sha ?? null;
      expect(head(yield* store.transaction(objectReview(42, "o/r", 7, null)))).toBe("b");
      expect(head(yield* store.transaction(objectReview(42, "o/r", 7, "a")))).toBe("a");
      expect(yield* store.transaction(objectReview(42, "o/r", 7, "c"))).toBeNull();
      expect(yield* store.transaction(objectRetryForAuthor(42, 7, "c", "main", 3))).toBe(false);
      expect(yield* store.transaction(objectRetryForAuthor(42, 7, "a", "release", 3))).toBe(false);
      expect(yield* store.transaction(objectRetryForAuthor(42, 7, "a", "main", 3))).toBe(true);
      const again = yield* store.transaction(objectReview(42, "o/r", 7, "a"));
      expect(again?.view.status).toBe("pending");
    }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "says people's replies to it are held, and until when, only while they are kept and not yet read",
    () =>
      Effect.gen(function* () {
        const store = yield* Store.RepoStore;
        const heard = yield* Store.Heard;
        yield* store.setMeta(REPO_ID, "42");
        yield* failed("a", 1);
        yield* failed("a", 2, 8 as PrNumber);
        const read = (pr: number) =>
          Effect.gen(function* () {
            let statements = 0;
            const r = yield* store.transaction(objectReview(42, "o/r", pr, null)).pipe(
              Effect.provideService(Statement.CurrentTransformer, (st) =>
                Effect.sync(() => {
                  statements += 1;
                  return st;
                }),
              ),
            );
            return { view: r?.view, statements };
          });
        // None kept: none said, the view as before; the review, whether one is kept.
        const none = yield* read(7);
        expect(none.view).not.toHaveProperty("replies_held");
        expect(none.statements).toBe(3);
        // Kept, and read at the next wake: none said; the pace read too.
        for (const pr of [7, 8] as const)
          yield* heard.keep(`d${pr}`, [{ kind: "said", pr: pr as PrNumber, by: "ann" }], 3);
        const due = yield* read(7);
        expect(due.view).toEqual(none.view);
        expect(due.statements).toBe(4);
        // The step held: until its end, for each PR kept.
        yield* heard.setPace({ start: 0, spent: 171, hold: 30_000, backoff: [] });
        for (const pr of [7, 8])
          expect((yield* read(pr)).view?.replies_held, String(pr)).toEqual({
            until: new Date(30_000).toISOString(),
            reason: "held",
          });
        // PR 7 backing off past the hold: its own; PR 8, not backing off, none at all.
        yield* heard.setPace({
          start: 0,
          spent: 0,
          hold: 0,
          backoff: [{ pr: 7 as PrNumber, n: 2, until: 240_000 }],
        });
        expect((yield* read(7)).view?.replies_held).toEqual({
          until: new Date(240_000).toISOString(),
          reason: "backed_off",
        });
        expect((yield* read(8)).view).not.toHaveProperty("replies_held");
        // Both, the step's hold the later: held, until it.
        yield* heard.setPace({
          start: 0,
          spent: 171,
          hold: 300_000,
          backoff: [{ pr: 7 as PrNumber, n: 1, until: 60_000 }],
        });
        expect((yield* read(7)).view?.replies_held).toEqual({
          until: new Date(300_000).toISOString(),
          reason: "held",
        });
        // A pace that is not one: none said, never a throw.
        yield* store.setMeta(Store.REPLIES_PACE_KEY, "{");
        expect((yield* read(7)).view).toEqual(none.view);
      }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "says replies held of the PR whose replies they are, by its own back-off, on a clock past zero",
    () =>
      Effect.gen(function* () {
        yield* TestClock.adjust(100_000);
        const now = 100_000;
        const store = yield* Store.RepoStore;
        const heard = yield* Store.Heard;
        yield* store.setMeta(REPO_ID, "42");
        yield* failed("a", 1);
        yield* failed("a", 2, 8 as PrNumber);
        const read = (pr: number) =>
          Effect.gen(function* () {
            let statements = 0;
            const r = yield* store.transaction(objectReview(42, "o/r", pr, null)).pipe(
              Effect.provideService(Statement.CurrentTransformer, (st) =>
                Effect.sync(() => {
                  statements += 1;
                  return st;
                }),
              ),
            );
            return { held: r?.view.replies_held, statements };
          });
        const at = (t: number) => new Date(t).toISOString();
        const pace = (
          hold: number,
          backoff: ReadonlyArray<{ pr: PrNumber; n: number; until: number }> = [],
        ) => heard.setPace({ start: now, spent: 171, hold, backoff });
        // A reply kept on PR 7 alone, the step held: PR 8, none kept, nothing said, its cost as
        // ever.
        yield* heard.keep("d7", [{ kind: "said", pr: 7 as PrNumber, by: "ann" }], 3);
        yield* pace(130_000);
        expect(yield* read(8)).toEqual({ held: undefined, statements: 3 });
        expect((yield* read(7)).held).toEqual({ until: at(130_000), reason: "held" });
        // Both kept, PR 7 backing off past the hold: its own back-off for it, the hold for PR 8.
        yield* heard.keep("d8", [{ kind: "said", pr: 8 as PrNumber, by: "ann" }], 3);
        yield* pace(130_000, [{ pr: 7 as PrNumber, n: 2, until: 340_000 }]);
        expect((yield* read(7)).held).toEqual({ until: at(340_000), reason: "backed_off" });
        expect((yield* read(8)).held).toEqual({ until: at(130_000), reason: "held" });
        // The hold and the back-off ending together: its back-off.
        yield* pace(200_000, [{ pr: 7 as PrNumber, n: 2, until: 200_000 }]);
        expect((yield* read(7)).held).toEqual({ until: at(200_000), reason: "backed_off" });
        // A hold at exactly now, and a hold and a back-off past: nothing said.
        yield* pace(now);
        expect((yield* read(7)).held).toBeUndefined();
        yield* pace(50_000, [{ pr: 7 as PrNumber, n: 1, until: 60_000 }]);
        expect((yield* read(7)).held).toBeUndefined();
        // A hold past the most: until the most.
        yield* pace(now + 9 * Store.REPLIES_HOLD_MOST_MS);
        expect((yield* read(8)).held).toEqual({
          until: at(now + Store.REPLIES_HOLD_MOST_MS),
          reason: "held",
        });
        // A row listing a PR twice: no pace, nothing said, never a throw.
        yield* store.setMeta(
          Store.REPLIES_PACE_KEY,
          JSON.stringify({
            start: now,
            spent: 0,
            hold: 300_000,
            backoff: [
              { pr: 7, n: 1, until: 300_000 },
              { pr: 7, n: 2, until: 400_000 },
            ],
          }),
        );
        expect((yield* read(7)).held).toBeUndefined();
      }).pipe(Effect.provide(stores)),
  );

  it.effect("refuses a repository id that is not the object's own", () =>
    Effect.gen(function* () {
      const store = yield* Store.RepoStore;
      yield* store.setMeta(REPO_ID, "42");
      const messages = [
        (yield* Effect.flip(store.transaction(objectReview(43, "o/r", 7, null)))).message,
        (yield* Effect.flip(store.transaction(objectRetryForAuthor(43, 7, "a", "main", 3))))
          .message,
      ];
      expect(messages).toEqual(Array(2).fill("the object holds repository 42, not 43"));
    }).pipe(Effect.provide(stores)),
  );
});

describe("a review's retries at the object", () => {
  it.effect("are three of one head: a fourth is refused", () =>
    Effect.gen(function* () {
      const store = yield* Store.RepoStore;
      const reviews = yield* Store.ReviewStore;
      yield* store.setMeta(REPO_ID, "42");
      const r = yield* reviews.startReview(
        7 as PrNumber,
        "a",
        "main",
        Option.none(),
        Option.none(),
        1,
      );
      /** The agent's run of it fails: claimed, and finished failed. */
      const fail = (now: number) =>
        Effect.gen(function* () {
          const claim = Option.getOrThrow(yield* reviews.claimReview(60_000, now)).claim;
          yield* reviews.finishReview(
            r.id,
            claim,
            {
              status: "failed",
              error: Option.some("the agent crashed"),
              refused: false,
              ranOut: Option.none(),
              summary: "",
              findings: [],
              asked: [],
            },
            now,
          );
        });
      const ran: Array<boolean> = [];
      for (let k = 0; k < 4; k++) {
        yield* fail(10 + k);
        ran.push(yield* store.transaction(objectRetryForAuthor(42, 7, "a", "main", 3)));
      }
      expect(ran).toEqual([true, true, true, false]);
    }).pipe(Effect.provide(stores)),
  );
});

describe("a repository object's read of a PR for its need", () => {
  it.effect("is its last exit, the newest events of the PR asked, and when it last joined", () =>
    Effect.gen(function* () {
      const store = yield* Store.RepoStore;
      yield* store.setMeta(REPO_ID, "42");
      expect(yield* store.transaction(objectNeed(42, "o/r", 8, 10))).toEqual({
        read: { lanes: [], posting: [], exits: [] },
        exit: null,
        events: [],
        enqueued: null,
      });
      yield* store.record(8 as PrNumber, "enqueued", "", 1);
      yield* store.record(9 as PrNumber, "held", "not this PR's", 2);
      yield* store.recordExit(
        "main",
        8,
        "ejected",
        "checks failed",
        Option.some("h1"),
        Lane.emptyPrSummary,
        3,
      );
      const read = yield* store.transaction(objectNeed(42, "o/r", 8, 10));
      expect([read.exit?.outcome, read.exit?.detail, read.exit?.head]).toEqual([
        "ejected",
        "checks failed",
        "h1",
      ]);
      // PR 8's own, newest first: none of PR 9's.
      expect(read.events.map((e) => e.kind)[0]).toBe("enqueued");
      expect(read.events.every((e) => e.message !== "not this PR's")).toBe(true);
      expect(read.enqueued).not.toBeNull();
      const refused = yield* Effect.flip(store.transaction(objectNeed(43, "o/r", 8, 10)));
      expect(refused.message).toBe("the object holds repository 42, not 43");
    }).pipe(Effect.provide(stores)),
  );

  it.effect("of a stack held on a layer, the events are that layer's, and its place is read", () =>
    Effect.gen(function* () {
      const store = yield* Store.RepoStore;
      yield* store.setMeta(REPO_ID, "42");
      const [waiting] = lane.entries;
      if (waiting === undefined) throw new Error("no entry");
      // Stack 7 of #7 and #9, its view's number its top, #9; #9 holds it. #7 asks.
      const held: Lane.Entry = {
        ...waiting,
        number: 7 as PrNumber,
        layers: [7 as PrNumber, 9 as PrNumber],
        state: {
          kind: "held",
          hold: { kind: "layer", number: 9 as PrNumber, hold: { kind: "draft" } },
        },
      };
      yield* store.saveLane("main", { ...Lane.emptyLane, entries: [held] });
      yield* store.record(7 as PrNumber, "held", "of the PR asked", 1);
      yield* store.record(9 as PrNumber, "held", "of the layer that holds it", 2);
      const read = yield* store.transaction(objectNeed(42, "o/r", 7, 10));
      expect(read.read.lanes.map((l) => l.entries.map((e) => [e.number, e.hold?.layer]))).toEqual([
        [[9, 9]],
      ]);
      expect(read.events.map((e) => e.message)).toEqual(["of the layer that holds it"]);
    }).pipe(Effect.provide(stores)),
  );
});
