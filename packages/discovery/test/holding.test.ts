// `drainHolding`: a run that holds the one run for the time its caller gives, not `HOLD_MS`.
import { describe, expect, it } from "@effect/vitest";
import { Installations } from "@mergeloop/github";
import { Discovered } from "@mergeloop/workspace";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { TestClock } from "effect/testing";
import { drain, drainHolding, HOLD_MS, RELEASE_MS } from "../src/index.ts";
import { Db } from "./support/db.ts";

/** Each hold a run asked for, as how long past its time it holds. */
const holding = (held: Array<number>) =>
  Layer.effect(
    Discovered,
    Effect.map(Discovered, (d) =>
      Discovered.of({
        ...d,
        hold: (holder, appId, now, until) => {
          held.push(until - now);
          return d.hold(holder, appId, now, until);
        },
      }),
    ),
  );

/** GitHub as an App with nothing to read: a run with no asks reads nothing. */
const app = Layer.succeed(
  Installations,
  Installations.of({
    appId: 1,
    page: () => Effect.die("unread"),
    installation: () => Effect.die("unread"),
    installationOf: () => Effect.die("unread"),
    repositories: () => Effect.die("unread"),
    repository: () => Effect.die("unread"),
    configured: () => Effect.die("unread"),
  }),
);

describe("drainHolding", () => {
  it.effect("holds the one run for the time it is given; drain for HOLD_MS", () =>
    Effect.gen(function* () {
      const held: Array<number> = [];
      const run = <A, E>(e: Effect.Effect<A, E, Installations | Discovered>) =>
        e.pipe(Effect.provide(Layer.merge(app, holding(held))));
      const a = yield* run(drainHolding(30_000));
      const b = yield* run(drain);
      expect([a.held, b.held]).toEqual([false, false]);
      expect(held).toEqual([30_000, HOLD_MS]);
    }).pipe(Effect.provide(Db)),
  );
});

describe("a drain's release", () => {
  it.effect("that never answers ends the run all the same, at RELEASE_MS", () =>
    Effect.gen(function* () {
      const stuck = Layer.effect(
        Discovered,
        Effect.map(Discovered, (d) => Discovered.of({ ...d, release: () => Effect.never })),
      );
      const run = yield* drainHolding(30_000).pipe(
        Effect.provide(Layer.merge(app, stuck)),
        Effect.forkChild,
      );
      yield* TestClock.adjust(RELEASE_MS - 1);
      expect(run.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust(1);
      const drained = yield* Fiber.join(run);
      expect(drained.held).toBe(false);
    }).pipe(Effect.provide(Db)),
  );
});
