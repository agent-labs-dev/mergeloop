// A review whose run is delivered, its end handed to the conclusion, while the worker that holds
// its claim fails a read. The delivered attempt is concluded, so it is no longer listed as
// awaited: no wait is chosen for it. Whatever the failure then does (a retry, or a failed end on
// the last try), the store takes nothing past the end due: the worker says it as lost.
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import { type PrNumber, ReviewSettings } from "@mergeloop/core";
import { defaultSettings } from "@mergeloop/queue";
import * as Store from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { ATTEMPTS, RETRY_AFTER_MS, type StartAnswer, worker } from "../src/Worker.ts";

const stores = Store.layer.pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })));
const T0 = 1_000_000;
const LOST: StartAnswer = { kind: "not yet", why: "the sandbox's answer to the start was lost" };

/** Where the delivery lands: during the take's read, or during the run's preparation. */
const world = (during: "pull" | "head", attempts: number) =>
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
    let armed = false;
    // The read the delivery lands during, then fails.
    const read = <A>(name: "pull" | "head", value: A) =>
      Effect.suspend(() =>
        armed && name === during
          ? Effect.andThen(
              store.attemptDelivered(
                { review: review.id, kind: "review", attempt: 1 },
                "head",
                "{}",
                { kind: "conclude" },
                T0 + RETRY_AFTER_MS,
              ),
              Effect.fail(new Error(`${name} unavailable`)),
            )
          : Effect.succeed(value),
      );
    let ended = 0;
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
        Effect.succeed({
          requested: true as const,
          settings: defaultSettings(),
          bars: ReviewSettings.DEFAULT_SETTINGS,
        }),
      filesChanged: () => Effect.succeed(1),
      headOf: () => read("head", "base"),
      threads: () => Effect.succeed([]),
      credential: () => Effect.succeed(Option.some({ onPlan: false })),
      // The first start records its run and loses its answer: the review waits.
      start: (ask) =>
        Effect.as(
          store.attemptAwaited({ kind: "review", review: ask.review, attempt: ask.attempt }, T0),
          LOST,
        ),
      failed: (r, done, _line, at) =>
        Effect.tap(store.finishReview(r.id, r.claim, done, at), (took) =>
          Effect.sync(() => {
            if (took) ended += 1;
          }),
        ),
    });
    const step = (at: number) =>
      Effect.gen(function* () {
        const taken = yield* w.take(at);
        if (taken.kind !== "ready") return taken.kind;
        const prepared = yield* w.prepare(taken, at);
        return prepared.kind === "asking" ? (yield* w.start(prepared, at)).kind : prepared.kind;
      });
    expect(yield* step(T0)).toBe("waiting");
    // Its attempts as a test sets them: on its last try, a failure ends it rather than retries.
    if (attempts > 0)
      yield* Effect.flatMap(SqlClient.SqlClient, (sql) =>
        sql.unsafe("UPDATE reviews SET attempts = ? WHERE id = ?", [attempts, review.id]),
      );
    armed = true;
    return { store, review, step, ended: () => ended };
  });

describe("a read that fails as the review's end is handed to the conclusion", () => {
  for (const during of ["pull", "head"] as const)
    for (const attempts of [0, ATTEMPTS - 1])
      it.effect(`is lost, nothing written, when ${during} fails, ${attempts} attempts spent`, () =>
        Effect.gen(function* () {
          const { store, review, step, ended } = yield* world(during, attempts);
          expect(yield* step(T0 + RETRY_AFTER_MS)).toBe("lost");
          // The delivered attempt is concluded: not listed as awaited, so no wait was chosen.
          expect(yield* store.attemptsAwaiting(review.id)).toEqual([]);
          // The review as the claim left it, its end still due; no attempt spent, none ended.
          expect(Option.getOrThrow(yield* store.review(review.id))).toMatchObject({
            status: "running",
            attempts,
            error: Option.none(),
          });
          expect(Option.getOrThrow(yield* store.deliveryDue(review.id)).attempt).toBe(1);
          expect(ended()).toBe(0);
        }).pipe(Effect.provide(stores)),
      );
});
