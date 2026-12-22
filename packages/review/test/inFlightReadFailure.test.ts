// A lost start answer can still have a live run. Until that run could no longer be going, a
// failure on a later pass spends no attempt and ends nothing: the review waits.
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import { type PrNumber, ReviewSettings } from "@mergeloop/core";
import { defaultSettings } from "@mergeloop/queue";
import * as Store from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import {
  ATTEMPTS,
  NOT_YET_FOR_MS,
  RETRY_AFTER_MS,
  type StartAnswer,
  worker,
} from "../src/Worker.ts";

const stores = Store.layer.pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })));
const T0 = 1_000_000;
const READS = ["pull", "told", "files", "head", "credential"] as const;
const LOST: StartAnswer = { kind: "not yet", why: "the sandbox's answer to the start was lost" };

/** A review whose first start records its run and loses the answer; `fail` and `answer` set what a later pass meets. */
const world = Effect.gen(function* () {
  const store = yield* Store.ReviewStore;
  const review = yield* store.startReview(
    7 as PrNumber,
    "head",
    "main",
    Option.none(),
    Option.some("earlier"),
    T0,
  );
  const now = { fail: undefined as (typeof READS)[number] | undefined, answer: LOST, at: T0 };
  const read = <A>(name: (typeof READS)[number], value: A) =>
    Effect.suspend(() =>
      now.fail === name ? Effect.fail(new Error(`${name} unavailable`)) : Effect.succeed(value),
    );
  const w = worker({
    place: { installationId: 1, repoId: 2, publicUrl: "https://example.com" },
    repo: "o/r",
    store,
    pull: () =>
      read("pull", {
        head: "head",
        fork: false,
        base: "main",
        trunk: "main",
        private: false,
        changedFiles: 1,
      }),
    told: () =>
      read("told", {
        requested: true as const,
        settings: defaultSettings(),
        bars: ReviewSettings.DEFAULT_SETTINGS,
      }),
    filesChanged: () => read("files", 1),
    headOf: () => read("head", "base"),
    threads: () => Effect.succeed([]),
    credential: () => read("credential", Option.some({ onPlan: false })),
    start: (ask) =>
      Effect.suspend(() =>
        now.answer === LOST
          ? Effect.as(
              store.attemptAwaited(
                { kind: "review", review: ask.review, attempt: ask.attempt },
                now.at,
              ),
              LOST,
            )
          : Effect.succeed(now.answer),
      ),
    failed: (r, done, _line, at) => store.finishReview(r.id, r.claim, done, at),
  });
  const step = (at: number) =>
    Effect.gen(function* () {
      const taken = yield* w.take(at);
      if (taken.kind !== "ready") return taken.kind;
      const prepared = yield* w.prepare(taken, at);
      return prepared.kind === "asking" ? (yield* w.start(prepared, at)).kind : prepared.kind;
    });
  const row = Effect.map(store.review(review.id), Option.getOrThrow);
  expect(yield* step(T0)).toBe("waiting");
  return { store, review, now, step, row };
});

describe("a failure after a start whose answer was lost", () => {
  for (const failedRead of READS)
    it.effect(`waits, spending no attempt, when ${failedRead} cannot be read`, () =>
      Effect.gen(function* () {
        const { store, review, now, step, row } = yield* world;
        now.fail = failedRead;
        // More passes than a review has attempts, all inside the run's time.
        expect(ATTEMPTS * RETRY_AFTER_MS).toBeLessThan(NOT_YET_FOR_MS);
        for (let i = 1; i <= ATTEMPTS + 1; i++)
          expect(yield* step(T0 + i * RETRY_AFTER_MS)).toBe("waiting");
        expect(yield* store.attemptsAwaiting(review.id)).toHaveLength(1);
        expect(yield* row).toMatchObject({ status: "pending", attempts: 0 });
      }).pipe(Effect.provide(stores)),
    );

  it.effect("waits when the next start fails for now", () =>
    Effect.gen(function* () {
      const { now, step, row } = yield* world;
      now.answer = { kind: "for now", why: "the count could not be taken" };
      expect(yield* step(T0 + RETRY_AFTER_MS)).toBe("waiting");
      expect(yield* row).toMatchObject({ status: "pending", attempts: 0 });
    }).pipe(Effect.provide(stores)),
  );

  for (const failedRead of ["pull", "files"] as const)
    it.effect(
      `waits to the last millisecond its run could be going, then spends an attempt on ${failedRead}`,
      () =>
        Effect.gen(function* () {
          const { now, step, row } = yield* world;
          now.fail = failedRead;
          expect(yield* step(T0 + NOT_YET_FOR_MS - 1)).toBe("waiting");
          expect(yield* row).toMatchObject({ status: "pending", attempts: 0 });
          expect(yield* step(T0 + NOT_YET_FOR_MS + RETRY_AFTER_MS)).toBe("retried");
          expect(yield* row).toMatchObject({ status: "pending", attempts: 1 });
        }).pipe(Effect.provide(stores)),
    );

  it.effect("waits by its newest run's record, where two were sent", () =>
    Effect.gen(function* () {
      const { store, review, now, step, row } = yield* world;
      const later = T0 + 10 * RETRY_AFTER_MS;
      now.at = later;
      expect(yield* step(later)).toBe("waiting");
      expect(yield* store.attemptsAwaiting(review.id)).toHaveLength(2);
      now.fail = "pull";
      // Past the first run's time, inside the second's.
      expect(yield* step(later + NOT_YET_FOR_MS - 1)).toBe("waiting");
      expect(yield* row).toMatchObject({ status: "pending", attempts: 0 });
    }).pipe(Effect.provide(stores)),
  );

  it.effect("spends an attempt at once where no run was ever sent", () =>
    Effect.gen(function* () {
      const store = yield* Store.ReviewStore;
      const review = yield* store.startReview(
        7 as PrNumber,
        "head",
        "main",
        Option.none(),
        Option.none(),
        T0,
      );
      const w = worker({
        place: { installationId: 1, repoId: 2, publicUrl: "https://example.com" },
        repo: "o/r",
        store,
        pull: () => Effect.fail(new Error("pull unavailable")),
        told: () => Effect.die("unreached"),
        filesChanged: () => Effect.die("unreached"),
        headOf: () => Effect.die("unreached"),
        threads: () => Effect.die("unreached"),
        credential: () => Effect.die("unreached"),
        start: () => Effect.die("unreached"),
        failed: (r, done, _line, at) => store.finishReview(r.id, r.claim, done, at),
      });
      expect((yield* w.take(T0)).kind).toBe("retried");
      expect(Option.getOrThrow(yield* store.review(review.id))).toMatchObject({ attempts: 1 });
    }).pipe(Effect.provide(stores)),
  );
});
