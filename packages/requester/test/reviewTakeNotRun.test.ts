// A review's run whose agent the provider would not run, as the review requester takes its
// delivery: its count taken back once the store has taken the delivery, its spend written first
// for billing to judge by, as a queue job's is (`adapter.ts`); the Rust's `counted`, which takes a
// job's count back on `JobOutcome::Unavailable`. A run that ran, or a private repo's, takes nothing.
import { describe, expect, it } from "@effect/vitest";
import type { Metered } from "@mergeloop/core";
import type { Front } from "@mergeloop/sandbox";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type { Delivered } from "../src/contract.ts";
import type { Spent } from "../src/queueJob.ts";
import { runKeyOf } from "../src/request.ts";
import {
  type Named,
  REVIEW_TAG,
  type ReviewAsk,
  reviewIdOf,
  reviewRequest,
} from "../src/review.ts";
import { type ReviewStore, reviewTake } from "../src/reviewTake.ts";
import { delivered, failure, output, PLACE, settings, TRUNK_SHA, unfinished } from "./support.ts";

const NODE = "R_node";
const PR = 7;

/** The proxy's record of a run whose provider refused it and never answered. */
const REFUSED: Metered.Summary = {
  unit: "usd",
  amount: 0,
  tokens: { input: 0, cacheRead: 0, cacheWrite: 0, cacheWriteLong: 0, output: 0 },
  model: "claude-x",
  refusals: 1,
  responses: 0,
  cut: 0,
};

const ask = (attempt: number): ReviewAsk => ({
  place: PLACE,
  repo: "o/r",
  pr: PR,
  review: 12,
  attempt,
  head: "a".repeat(40),
  trunk: "main",
  onto: TRUNK_SHA,
  below: null,
  fork: false,
  settings: settings({ model: "claude-x" }),
  onPlan: false,
  depth: "standard",
  since: null,
  reviewed: null,
  answered: [],
  sentBack: [],
  files: 9,
});

/** The proxy's record of a run whose model answered. */
const SPENT: Metered.Summary = { ...REFUSED, amount: 0.4, refusals: 0, responses: 3 };

const TOLD = [{ kind: "agent-unavailable", message: "the provider refused" }];

const named = (attempt: number): Named => ({ kind: "review", pr: PR, review: 12, attempt });

const requestOf = (attempt: number): Front.Asked => {
  const b = reviewRequest(ask(attempt));
  if (b._tag !== "Request") throw new Error(b.why);
  return b.request;
};

/** Attempt `attempt`'s delivery: not run (the provider refused its agent), or as `how` says. */
const deliveryOf = (
  attempt: number,
  how: "not run" | "failed" | "timed out" | "reviewed" = "not run",
  metered: Metered.Summary | null = REFUSED,
): Delivered => {
  const r = requestOf(attempt);
  const d =
    how === "reviewed"
      ? delivered(r, output(), { outcome: { type: "done" }, events: [] }, REVIEW_TAG)
      : delivered(
          r,
          failure("Unfinished"),
          unfinished(
            how === "not run" ? "unavailable" : how === "failed" ? "failed" : "timed_out",
            "x",
          ),
          REVIEW_TAG,
        );
  // What the run told, kept with its spend.
  const told = how === "not run" && d.ran !== null ? { ...d.ran, events: TOLD } : d.ran;
  return { ...d, ran: told, metered };
};

/**
 * The review worker's store as the real one keeps it: an attempt awaited is concluded once; told
 * again, it is a replay, taken and changing nothing; one never awaited is not awaited. `log` is
 * every step, in order, the store's, the spend's and the take-back's.
 */
const world = (
  o: {
    readonly isPrivate?: boolean;
    readonly takeBackFails?: number;
    readonly spentFails?: number;
    readonly noNodeId?: boolean;
  } = {},
) => {
  const log: Array<string> = [];
  const awaited = new Set<number>();
  const concluded = new Set<number>();
  const spent: Array<Spent> = [];
  let fails = o.takeBackFails ?? 0;
  let spentFails = o.spentFails ?? 0;
  let privacyRead = 0;
  const reviewed: ReviewStore["reviewed"] = (n) =>
    Effect.sync(() => {
      if (n.kind !== "review" || !awaited.has(n.attempt)) return "not awaited" as const;
      log.push(concluded.has(n.attempt) ? `replayed ${n.attempt}` : `concluded ${n.attempt}`);
      concluded.add(n.attempt);
      return "concluded" as const;
    });
  const take = reviewTake({
    place: PLACE,
    runner: { tag: REVIEW_TAG } as never,
    store: { reviewed, answered: () => Effect.die("no answer here") },
    runs: {
      counted: () => Effect.void,
      takenBack: (run, isPrivate, why) =>
        Effect.suspend(() => {
          if (fails > 0) {
            fails -= 1;
            return Effect.fail("billing is down");
          }
          log.push(`taken back ${run} ${why}${isPrivate ? " private" : ""}`);
          return Effect.void;
        }),
    },
    history: {
      spent: (s) =>
        Effect.suspend(() => {
          if (spentFails > 0) {
            spentFails -= 1;
            return Effect.fail("the history is down");
          }
          return Effect.void;
        }).pipe(
          Effect.andThen(
            Effect.sync(() => {
              spent.push(s);
              log.push(`spent ${s.jobKey}`);
            }),
          ),
        ),
    },
    repoNodeId:
      o.noNodeId === true ? Effect.fail("the node id cannot be read") : Effect.succeed(NODE),
    isPrivate: Effect.sync(() => {
      privacyRead += 1;
      return o.isPrivate ?? false;
    }),
  });
  return {
    log,
    spent,
    await: (attempt: number) => awaited.add(attempt),
    delivered: take.delivered,
    privacyRead: () => privacyRead,
  };
};

const key = (attempt: number) => runKeyOf(NODE, reviewIdOf(named(attempt)));

describe("a review's run the provider would not run", () => {
  it.effect(
    "is taken back once the store has taken its delivery, its spend written first from the proxy's record",
    () =>
      Effect.gen(function* () {
        const w = world();
        w.await(1);
        expect(yield* w.delivered(deliveryOf(1))).toBe("ack");
        expect(w.log).toEqual(["concluded 1", `spent ${key(1)}`, `taken back ${key(1)} not run`]);
        expect(w.spent).toEqual([
          {
            jobKey: key(1),
            attempt: 1,
            pr: PR,
            task: "review",
            effort: deliveryOf(1).request.settings.effort,
            metered: REFUSED,
            events: TOLD,
          },
        ]);
      }),
  );

  it.effect(
    "its take-back failing: left unacked; told again, the store changes nothing and it is taken back",
    () =>
      Effect.gen(function* () {
        const w = world({ takeBackFails: 1 });
        w.await(1);
        expect(Exit.isFailure(yield* Effect.exit(w.delivered(deliveryOf(1))))).toBe(true);
        expect(yield* w.delivered(deliveryOf(1))).toBe("ack");
        expect(w.log).toEqual([
          "concluded 1",
          `spent ${key(1)}`,
          "replayed 1",
          `spent ${key(1)}`,
          `taken back ${key(1)} not run`,
        ]);
      }),
  );

  it.effect(
    "its spend not written: the take fails, nothing taken back; told again, the spend written and taken back",
    () =>
      Effect.gen(function* () {
        const w = world({ spentFails: 1 });
        w.await(1);
        expect(Exit.isFailure(yield* Effect.exit(w.delivered(deliveryOf(1))))).toBe(true);
        expect(w.log).toEqual(["concluded 1"]);
        expect(yield* w.delivered(deliveryOf(1))).toBe("ack");
        expect(w.log).toEqual([
          "concluded 1",
          "replayed 1",
          `spent ${key(1)}`,
          `taken back ${key(1)} not run`,
        ]);
      }),
  );

  it.effect(
    "a run that ran with no record of the proxy's: nothing to write, its repository's node id not read",
    () =>
      Effect.gen(function* () {
        const w = world({ noNodeId: true });
        w.await(1);
        expect(yield* w.delivered(deliveryOf(1, "reviewed", null))).toBe("ack");
        expect(w.log).toEqual(["concluded 1"]);
        // One with a record to write needs it: unread, the take fails.
        w.await(2);
        expect(
          Exit.isFailure(yield* Effect.exit(w.delivered(deliveryOf(2, "reviewed", SPENT)))),
        ).toBe(true);
      }),
  );

  it.effect(
    "told again once taken back: taken back by the same key, which billing takes once",
    () =>
      Effect.gen(function* () {
        const w = world();
        w.await(1);
        yield* w.delivered(deliveryOf(1));
        yield* w.delivered(deliveryOf(1));
        expect(w.log.filter((l) => l.startsWith("taken back"))).toEqual([
          `taken back ${key(1)} not run`,
          `taken back ${key(1)} not run`,
        ]);
      }),
  );

  it.effect("each attempt its own: the first not run taken back, the second that ran kept", () =>
    Effect.gen(function* () {
      const w = world();
      w.await(1);
      w.await(2);
      yield* w.delivered(deliveryOf(1));
      yield* w.delivered(deliveryOf(2, "reviewed", null));
      expect(w.log).toEqual([
        "concluded 1",
        `spent ${key(1)}`,
        `taken back ${key(1)} not run`,
        "concluded 2",
      ]);
      expect(key(1)).not.toBe(key(2));
    }),
  );

  it.effect(
    "a run that ran, failed or ran out of time: its spend written, nothing taken back",
    () =>
      Effect.gen(function* () {
        for (const how of ["failed", "timed out", "reviewed"] as const) {
          const w = world();
          w.await(1);
          expect(yield* w.delivered(deliveryOf(1, how, SPENT)), how).toBe("ack");
          expect(w.log, how).toEqual(["concluded 1", `spent ${key(1)}`]);
          expect(
            w.spent.map((s) => [s.task, s.metered.amount]),
            how,
          ).toEqual([["review", 0.4]]);
          // Its privacy not read: nothing of it is taken back.
          expect(w.privacyRead(), how).toBe(0);
        }
      }),
  );

  it.effect(
    "a private repo's: its spend written, as a queue job's is; its take-back counts nothing",
    () =>
      Effect.gen(function* () {
        for (const how of ["not run", "reviewed"] as const) {
          const w = world({ isPrivate: true });
          w.await(1);
          expect(yield* w.delivered(deliveryOf(1, how)), how).toBe("ack");
          expect(w.log, how).toEqual(
            how === "not run"
              ? ["concluded 1", `spent ${key(1)}`, `taken back ${key(1)} not run private`]
              : ["concluded 1", `spent ${key(1)}`],
          );
        }
      }),
  );

  it.effect("each attempt's spend its own, under its own key and attempt", () =>
    Effect.gen(function* () {
      const w = world();
      w.await(1);
      w.await(2);
      yield* w.delivered(deliveryOf(1, "reviewed", SPENT));
      yield* w.delivered(deliveryOf(2, "reviewed", SPENT));
      expect(w.spent.map((s) => [s.jobKey, s.attempt])).toEqual([
        [key(1), 1],
        [key(2), 1],
      ]);
    }),
  );

  it.effect("one not awaited: dropped, nothing written or taken back", () =>
    Effect.gen(function* () {
      const w = world();
      expect(yield* w.delivered(deliveryOf(1))).toBe("ack");
      expect(w.log).toEqual([]);
    }),
  );

  it.effect("with no record of the proxy's: no spend written, the take-back left to billing", () =>
    Effect.gen(function* () {
      const w = world();
      w.await(1);
      yield* w.delivered(deliveryOf(1, "not run", null));
      expect(w.log).toEqual(["concluded 1", `taken back ${key(1)} not run`]);
    }),
  );
});
