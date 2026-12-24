// The review worker's take of a review's delivery (`Deliveries.ts`), over a real `ReviewStore` on
// SQLite: what each end comes to, as the Rust's run of a review reads it, and what the take tells
// the review's requester and the log.
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import { type PrNumber, Review } from "@mergeloop/core";
import * as Store from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  type DeliveredEnd,
  endOf,
  keptEnd,
  keptOf,
  reviewDeliveriesOf,
} from "../src/Deliveries.ts";
import { ATTEMPTS, NO_KEY, RETRY_AFTER_MS } from "../src/Worker.ts";

const stores = Store.layer.pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })));
const HEAD = "h".repeat(40);
const RAN_OUT: Review.RanOut = {
  limit: "time",
  budget: {
    provider: "anthropic",
    model: "opus",
    effort: "high",
    depth: "standard",
    timeout_secs: 900,
    max_turns: 101,
  },
};

/** No line kept: these deliveries are of reviews, which say none of their own. */
const noLine = () => Effect.void;

describe("a delivery kept on its attempt's row", () => {
  it("reads back as it was written, a finding's absent fields absent, and none for another text", () => {
    const finding = Schema.decodeUnknownSync(Review.Finding)({
      id: "f1",
      kind: "other",
      title: "t",
      file: "a.rs",
      confidence: 90,
      lean: "change",
      finding: "f",
      unsure: "u",
      checked: [],
      would_clear: "w",
      suggestion: "s",
    });
    const ended: DeliveredEnd = { kind: "reviewed", output: { summary: "s", findings: [finding] } };
    const kept = keptOf(ended, "release", { calls: 1 }, [{ kind: "x" }]);
    expect(keptEnd(kept)).toEqual(Option.some({ ended, trunk: "release" }));
    // No spend written as none, so that it reads back.
    expect(keptEnd(keptOf(ended, "main", undefined, []))).toEqual(
      Option.some({ ended, trunk: "main" }),
    );
    expect(JSON.parse(kept)).toMatchObject({ metered: { calls: 1 }, events: [{ kind: "x" }] });
    expect(keptEnd('{"ended":{"kind":"nothing"}}')).toEqual(Option.none());
    expect(keptEnd("not json")).toEqual(Option.none());
  });
});

describe("what a review's delivery comes to", () => {
  it("drops it for a moved head, runs a failure again, and hands the rest to the conclusion", () => {
    const retry = (error: string): Store.DeliveryEnd => ({
      kind: "retry",
      error,
      after: RETRY_AFTER_MS,
      below: ATTEMPTS,
    });
    const cases: ReadonlyArray<readonly [DeliveredEnd, Store.DeliveryEnd]> = [
      [{ kind: "outdated" }, { kind: "stale" }],
      [{ kind: "failed", why: "502" }, retry("502")],
      [{ kind: "unavailable", why: "overloaded" }, retry("overloaded")],
      // A run's failure is retried whatever it says: a missing key is caught before a run.
      [{ kind: "failed", why: `${NO_KEY} in it` }, retry(`${NO_KEY} in it`)],
      [{ kind: "unavailable", why: `${NO_KEY} for it` }, retry(`${NO_KEY} for it`)],
      [{ kind: "reviewed", output: { summary: "s", findings: [] } }, { kind: "conclude" }],
      [{ kind: "ranOut", ranOut: RAN_OUT, why: "time" }, { kind: "conclude" }],
    ];
    for (const [d, end] of cases) expect(endOf(d), d.kind).toEqual(end);
  });

  it.effect("concluded, it says so; one that changed nothing of its review is logged once", () =>
    Effect.gen(function* () {
      const store = yield* Store.ReviewStore;
      const deliveries = reviewDeliveriesOf(store, noLine);
      const r = yield* store.startReview(
        7 as PrNumber,
        HEAD,
        "main",
        Option.none(),
        Option.none(),
        0,
      );
      const c = Option.getOrThrow(yield* store.claimReview(600_000, 0));
      yield* store.attemptAwaited({ review: r.id, kind: "review", attempt: c.claim }, 0);
      const logs: Array<string> = [];
      const logged = Logger.layer([Logger.make((l) => void logs.push(Logger.formatLogFmt.log(l)))]);
      const named = { review: r.id, attempt: c.claim };
      // Not awaited: no such attempt. Nothing logged here: the requester's drop says it.
      expect(
        yield* deliveries
          .reviewed({ ...named, attempt: 9 }, { kind: "outdated" }, HEAD, "{}")
          .pipe(Effect.provide(logged)),
      ).toBe("not awaited");
      // Of another head: concluded, the review as it was, said once.
      expect(
        yield* deliveries
          .reviewed(named, { kind: "outdated" }, "x".repeat(40), "{}")
          .pipe(Effect.provide(logged)),
      ).toBe("concluded");
      expect(Option.getOrThrow(yield* store.review(r.id)).status).toBe("running");
      expect(logs).toHaveLength(1);
      expect(logs[0]).toContain(`review=${r.id}`);
      expect(logs[0]).toContain(`attempt=${c.claim}`);
    }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "the caller's hook runs, in one with the take, only where the take makes work due: taken as due, or put back to try again",
    () =>
      Effect.gen(function* () {
        const reviewed: DeliveredEnd = { kind: "reviewed", output: { summary: "s", findings: [] } };
        for (const [what, d, head, attempt, twice, hooked] of [
          ["not awaited", reviewed, HEAD, 9, false, 0],
          ["of another head", reviewed, "x".repeat(40), 0, false, 0],
          ["outdated", { kind: "outdated" }, HEAD, 0, false, 0],
          ["failed, tried again", { kind: "failed", why: "502" }, HEAD, 0, false, 1],
          ["reviewed", reviewed, HEAD, 0, false, 1],
          ["reviewed, told again", reviewed, HEAD, 0, true, 1],
        ] as const)
          yield* Effect.gen(function* () {
            const store = yield* Store.ReviewStore;
            const calls: Array<string> = [];
            const deliveries = reviewDeliveriesOf(store, noLine, {
              also: Effect.sync(() => void calls.push("also")),
              inOne: (self) =>
                Effect.andThen(
                  Effect.sync(() => void calls.push("in one")),
                  self,
                ),
            });
            const r = yield* store.startReview(
              7 as PrNumber,
              HEAD,
              "main",
              Option.none(),
              Option.none(),
              0,
            );
            const c = Option.getOrThrow(yield* store.claimReview(600_000, 0));
            yield* store.attemptAwaited({ review: r.id, kind: "review", attempt: c.claim }, 0);
            const named = { review: r.id, attempt: attempt === 0 ? c.claim : attempt };
            yield* deliveries.reviewed(named, d, head, keptOf(d, "main", null, []));
            if (twice) yield* deliveries.reviewed(named, d, head, keptOf(d, "main", null, []));
            expect(calls.filter((x) => x === "also").length, what).toBe(hooked);
            // Each take in one with its hook, whether it ran.
            expect(calls.filter((x) => x === "in one").length, what).toBe(twice ? 2 : 1);
          }).pipe(Effect.provide(stores));
      }),
  );

  it.effect("with no hook given, a delivery made due is taken as ever", () =>
    Effect.gen(function* () {
      const store = yield* Store.ReviewStore;
      const r = yield* store.startReview(
        7 as PrNumber,
        HEAD,
        "main",
        Option.none(),
        Option.none(),
        0,
      );
      const c = Option.getOrThrow(yield* store.claimReview(600_000, 0));
      yield* store.attemptAwaited({ review: r.id, kind: "review", attempt: c.claim }, 0);
      const d: DeliveredEnd = { kind: "reviewed", output: { summary: "s", findings: [] } };
      expect(
        yield* reviewDeliveriesOf(store, noLine).reviewed(
          { review: r.id, attempt: c.claim },
          d,
          HEAD,
          keptOf(d, "main", null, []),
        ),
      ).toBe("concluded");
      expect(yield* store.endsDue(1)).toHaveLength(1);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("taken, it does to the review what its end comes to, and logs nothing", () =>
    Effect.gen(function* () {
      const store = yield* Store.ReviewStore;
      const deliveries = reviewDeliveriesOf(store, noLine);
      const logs: Array<string> = [];
      const logged = Logger.layer([Logger.make((l) => void logs.push(Logger.formatLogFmt.log(l)))]);
      const r = yield* store.startReview(
        7 as PrNumber,
        HEAD,
        "main",
        Option.none(),
        Option.none(),
        0,
      );
      const c = Option.getOrThrow(yield* store.claimReview(600_000, 0));
      yield* store.attemptAwaited({ review: r.id, kind: "review", attempt: c.claim }, 0);
      expect(
        yield* deliveries
          .reviewed({ review: r.id, attempt: c.claim }, { kind: "failed", why: "502" }, HEAD, "{}")
          .pipe(Effect.provide(logged)),
      ).toBe("concluded");
      expect(Option.getOrThrow(yield* store.review(r.id))).toMatchObject({
        status: "pending",
        attempts: 1,
        error: Option.some("502"),
      });
      expect(logs).toEqual([]);
    }).pipe(Effect.provide(stores)),
  );
});
