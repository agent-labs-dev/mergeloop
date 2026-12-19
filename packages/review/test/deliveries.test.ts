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
      const deliveries = reviewDeliveriesOf(store);
      const r = yield* store.startReview(7 as PrNumber, HEAD, Option.none(), Option.none(), 0);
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

  it.effect("taken, it does to the review what its end comes to, and logs nothing", () =>
    Effect.gen(function* () {
      const store = yield* Store.ReviewStore;
      const deliveries = reviewDeliveriesOf(store);
      const logs: Array<string> = [];
      const logged = Logger.layer([Logger.make((l) => void logs.push(Logger.formatLogFmt.log(l)))]);
      const r = yield* store.startReview(7 as PrNumber, HEAD, Option.none(), Option.none(), 0);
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
