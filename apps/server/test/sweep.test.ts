// Two sweeps at once: a delivery redelivered counts one try, not two.
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { Hooks } from "@mergeloop/github";
import { WebhookSecret } from "@mergeloop/webhooks";
import { Batch, migrate, primaryServices } from "@mergeloop/workspace";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { describe, expect, it } from "vitest";
import { SWEEP_ONCE } from "../src/Runs.ts";

const d1 = primaryServices.pipe(
  Layer.provideMerge(Layer.effectDiscard(migrate)),
  Layer.provideMerge(Batch.sqlite),
  Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })),
);

describe("two sweeps at once", () => {
  it("count one try of a delivery they both find failed", async () => {
    const out = await Effect.runPromise(
      Effect.gen(function* () {
        const listed = yield* Deferred.make<void>();
        let listings = 0;
        let redelivered = 0;
        const hooks = Layer.succeed(
          Hooks,
          Hooks.of({
            deliveries: () =>
              Effect.gen(function* () {
                listings++;
                // Both runs have listed before either redelivers.
                if (listings === 2) yield* Deferred.succeed(listed, undefined);
                yield* Effect.timeoutOption(Deferred.await(listed), "200 millis");
                return {
                  deliveries: [{ id: 9, guid: "g", statusCode: 500, event: "push" }],
                  reached: true,
                };
              }),
            redeliver: () =>
              Effect.sync(() => {
                redelivered++;
              }),
          }),
        );
        const run = SWEEP_ONCE.pipe(
          Effect.provide(Layer.merge(hooks, WebhookSecret.layerOf(Option.some("hush")))),
        );
        const a = yield* Effect.forkChild(run);
        const b = yield* Effect.forkChild(run);
        yield* Fiber.join(a);
        yield* Fiber.join(b);
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ tries: number }>`SELECT tries FROM redeliveries`;
        const out = { redelivered, tries: rows.map((r) => r.tries) };
        // Each lets the sweep go as it ends: the next runs.
        const before = listings;
        yield* run;
        return { ...out, nextRan: listings === before + 1 };
      }).pipe(Effect.provide(d1)),
    );
    expect(out).toEqual({ redelivered: 1, tries: [1], nextRan: true });
  });
});

describe("a sweep that outlives its hold", () => {
  it("writes nothing once the next holds the sweep: a try counts once", async () => {
    const out = await Effect.runPromise(
      Effect.gen(function* () {
        const go = yield* Deferred.make<void>();
        const second = yield* Deferred.make<void>();
        let listings = 0;
        let redelivered = 0;
        const hooks = Layer.succeed(
          Hooks,
          Hooks.of({
            deliveries: () =>
              Effect.gen(function* () {
                const me = ++listings;
                // The first waits here until the second holds the sweep and waits in turn.
                if (me === 1) yield* Deferred.await(go);
                if (me === 2) {
                  yield* Deferred.succeed(go, undefined);
                  yield* Deferred.await(second);
                }
                return {
                  deliveries: [{ id: 9, guid: "g", statusCode: 500, event: "push" }],
                  reached: true,
                };
              }),
            redeliver: () =>
              Effect.sync(() => {
                redelivered++;
              }),
          }),
        );
        const run = SWEEP_ONCE.pipe(
          Effect.provide(Layer.merge(hooks, WebhookSecret.layerOf(Option.some("hush")))),
        );
        const sql = yield* SqlClient.SqlClient;
        const first = yield* Effect.forkChild(Effect.result(run));
        while (listings === 0) yield* Effect.yieldNow;
        // Its hold ends while it waits; the next takes the sweep, and the first goes on while
        // the next still holds it.
        yield* sql`UPDATE redelivery_runs SET held_until = 0`;
        const next = yield* Effect.forkChild(run);
        const firstEnded = yield* Fiber.join(first);
        yield* Deferred.succeed(second, undefined);
        yield* Fiber.join(next);
        const rows = yield* sql<{ tries: number }>`SELECT tries FROM redeliveries`;
        return { redelivered, tries: rows.map((r) => r.tries), firstFailed: firstEnded._tag };
      }).pipe(Effect.provide(d1)),
    );
    expect(out).toEqual({ redelivered: 1, tries: [1], firstFailed: "Failure" });
  });
});

describe("a sweep's release", () => {
  it("that never answers ends the sweep all the same, at RELEASE_MS", async () => {
    const { RELEASE_MS } = await import("@mergeloop/discovery");
    const { Redeliveries } = await import("@mergeloop/workspace");
    const { TestClock } = await import("effect/testing");
    const ended = await Effect.runPromise(
      Effect.gen(function* () {
        const hooks = Layer.succeed(
          Hooks,
          Hooks.of({
            deliveries: () => Effect.succeed({ deliveries: [], reached: true }),
            redeliver: () => Effect.void,
          }),
        );
        const stuck = Layer.effect(
          Redeliveries,
          Effect.map(Redeliveries, (r) => Redeliveries.of({ ...r, release: () => Effect.never })),
        );
        const run = yield* SWEEP_ONCE.pipe(
          Effect.provide(Layer.mergeAll(hooks, WebhookSecret.layerOf(Option.some("hush")), stuck)),
          Effect.forkChild,
        );
        yield* TestClock.adjust(RELEASE_MS - 1);
        const early = run.pollUnsafe();
        yield* TestClock.adjust(1);
        yield* Fiber.join(run);
        return early === undefined;
      }).pipe(Effect.provide(Layer.merge(d1, TestClock.layer()))),
    );
    expect(ended).toBe(true);
  });
});
