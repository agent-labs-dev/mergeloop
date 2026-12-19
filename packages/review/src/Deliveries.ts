// The review worker's take of a delivered run of a review, over the store's (`attemptDelivered`):
// what the review's requester hands it of each delivery it owns. A delivery is matched by its
// attempt's record, never by the review's claim being that attempt: a run attached to under a
// later claim delivers under the earlier attempt it was sent as.
//
// What it comes to, as the Rust's run of a review reads a job's end: a head that moved drops the
// review for its newer head (stale); a failure outside the PR, or a provider that would not run
// the agent, runs it again later while it has attempts left; anything else (its findings, a
// limit it reached, a failure past its attempts) is the conclusion's to judge, post and say, handed on with the delivery kept on the attempt's row. One transaction concludes the
// attempt and does that to the review, before the requester acks the delivery.
import type { DeliveryEnd, DeliveryTaken, ReviewStore } from "@mergeloop/store";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { ATTEMPTS, RETRY_AFTER_MS } from "./Worker.ts";

/** What a delivered review attempt came to, as the review's requester reads it. */
export type DeliveredEnd =
  | { readonly kind: "reviewed" }
  | { readonly kind: "ranOut"; readonly why: string }
  | { readonly kind: "outdated" }
  | { readonly kind: "unavailable"; readonly why: string }
  | { readonly kind: "failed"; readonly why: string };

/** What a delivery does to its review, where the review still waits on it. */
export const endOf = (d: DeliveredEnd): DeliveryEnd => {
  switch (d.kind) {
    case "outdated":
      return { kind: "stale" };
    // Every failure of a run is retried, whatever its text says: a missing key is caught before a
    // run starts, as the Rust's was, and no failure a run delivers is told apart by its text.
    case "unavailable":
    case "failed":
      return { kind: "retry", error: d.why, after: RETRY_AFTER_MS, below: ATTEMPTS };
    case "reviewed":
    case "ranOut":
      return { kind: "conclude" };
  }
};

/** The review's deliveries, as the review's requester hands them over. */
export const reviewDeliveriesOf = (store: Pick<ReviewStore["Service"], "attemptDelivered">) => ({
  /**
   * Review `review`'s attempt `attempt`, of `head`, delivered: concluded, `kept` (the delivery,
   * JSON) on its row. Not awaited where the store records no such attempt: then nothing is written.
   */
  reviewed: (
    named: { readonly review: number; readonly attempt: number },
    d: DeliveredEnd,
    head: string,
    kept: string,
  ): Effect.Effect<"concluded" | "not awaited", unknown> =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const at = { review: named.review, kind: "review", attempt: named.attempt } as const;
      const taken: DeliveryTaken = yield* store.attemptDelivered(at, head, kept, endOf(d), now);
      if (taken === "not awaited") return "not awaited" as const;
      if (taken === "unchanged")
        yield* Effect.logInfo(
          "a review's delivery concluded its attempt and changed nothing of the review: it no longer waits on that run",
        ).pipe(Effect.annotateLogs({ review: named.review, attempt: named.attempt }));
      return "concluded" as const;
    }),
});
