// What each read of the repo saw, recorded through `RepoStatus` as the Rust's `read_repo` records
// it (`set_repo_read`): its visibility and the settings it runs with, at every read; a failure to
// record it said, the tick's outcome as it was.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { defaultSettings, RepoStatus } from "../src/index.ts";
import { RECORD_READ_WITHIN } from "../src/Loop.ts";
import { Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;

/** Up to `turns` turns of the event loop, until `done` holds: whether it held. */
const settled = (done: () => boolean, turns: number) =>
  Effect.gen(function* () {
    for (let i = 0; i < turns && !done(); i++)
      yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
    return done();
  });

describe("what a read of the repo saw", () => {
  it.effect("is recorded at each tick: made private, then public, each at the next", () => {
    const run = Run.new(new Fake((s) => s.addPr(pr(1))));
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tryTick();
        // One record a read: the tick's, and a step's that reads the repo again.
        expect(run.repoReads.length).toBeGreaterThan(0);
        expect(new Set(run.repoReads.map((r) => JSON.stringify(r)))).toEqual(
          new Set([JSON.stringify({ isPrivate: false, label: TRIGGER })]),
        );
        run.gh.state.private = true;
        yield* run.tryTick();
        expect(run.repoReads.at(-1)).toEqual({ isPrivate: true, label: TRIGGER });
        run.gh.state.private = false;
        yield* run.tryTick();
        expect(run.repoReads.at(-1)).toEqual({ isPrivate: false, label: TRIGGER });
      }),
      run.layer,
    );
  });

  it.effect("records the repo's own settings, its config file over the workspace's", () => {
    const run = Run.new(
      new Fake((s) => {
        s.config = Option.some("version: 1\nlabel: custom\n");
        s.addPr(pr(1));
      }),
    );
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tryTick();
        expect(run.repoReads.at(-1)).toEqual({ isPrivate: false, label: "custom" });
      }),
      run.layer,
    );
  });

  /** Two PRs queued and drained, recording failing as `fails` says: what came of it, and the logs. */
  const drained = (fails: Run["repoReadFails"]) =>
    Effect.gen(function* () {
      const run = Run.new(
        new Fake((s) => {
          s.addPr(pr(1));
          s.addPr(pr(2));
        }),
      );
      run.repoReadFails = fails;
      const logs: Array<string> = [];
      const outcome = yield* Effect.provide(
        Effect.gen(function* () {
          const drain = yield* Effect.forkChild(run.drain());
          // A hang waits out its bound on the test's clock.
          for (let i = 0; i < 400 && drain.pollUnsafe() === undefined; i++) {
            yield* TestClock.adjust(RECORD_READ_WITHIN);
            yield* Effect.yieldNow;
          }
          yield* Fiber.join(drain);
          return {
            merged: run.merged(),
            exits: yield* run.exits(),
            comments: [run.commentsOn(pr(1)), run.commentsOn(pr(2))],
          };
        }),
        Layer.merge(
          run.layer,
          Logger.layer([Logger.make((l) => void logs.push(Logger.formatLogFmt.log(l)))]),
        ),
      );
      const warned = logs.filter((l) =>
        l.includes("what the repo's read saw could not be recorded"),
      );
      return { outcome, warned, calls: run.repoReadCalls };
    });

  it.effect(
    "failing to record it, by the store's failure, a defect or a hang past its bound: the tick's whole outcome as it was, said once a read with the repo and the cause",
    () =>
      Effect.gen(function* () {
        expect(RECORD_READ_WITHIN).toEqual(Duration.seconds(5));
        const clean = yield* drained(false);
        expect(clean.outcome.merged).toEqual([1, 2]);
        expect(clean.warned).toEqual([]);
        for (const [fails, cause] of [
          ["fails", "D1_OVERLOADED_42"],
          ["dies", "the store's driver threw"],
          ["hangs", "TimeoutError"],
        ] as const) {
          const bad = yield* drained(fails);
          expect(bad.outcome, fails).toEqual(clean.outcome);
          expect(bad.warned.length, fails).toBe(bad.calls);
          expect(bad.calls, fails).toBeGreaterThan(0);
          for (const w of bad.warned) {
            expect(w, fails).toContain("level=WARN");
            expect(w, fails).toContain("repo=o/r");
            expect(w, fails).toContain(cause);
          }
        }
      }),
  );

  it.effect(
    "a record that hangs holds its read for its bound exactly, then the read goes on",
    () => {
      const run = Run.new(new Fake((s) => s.addPr(pr(1))));
      run.repoReadFails = "hangs";
      return Effect.provide(
        Effect.gen(function* () {
          const tick = yield* Effect.forkChild(run.tick());
          const goneOn = () => run.repoReadCalls > 1 || tick.pollUnsafe() !== undefined;
          // The tick reaches the first read's record.
          expect(yield* settled(() => run.repoReadCalls > 0, 2_000)).toBe(true);
          yield* TestClock.adjust(Duration.subtract(RECORD_READ_WITHIN, Duration.millis(1)));
          // Still the first read's record: the tick does not go on, however long it is given.
          expect(yield* settled(goneOn, 200)).toBe(false);
          expect(run.repoReadCalls).toBe(1);
          yield* TestClock.adjust(Duration.millis(1));
          // Cut at its bound: the tick goes on, to its end or the next read's record.
          expect(yield* settled(goneOn, 2_000)).toBe(true);
          yield* Fiber.interrupt(tick);
        }),
        run.layer,
      );
    },
  );

  it.effect("an interruption while recording it still interrupts the tick", () => {
    const run = Run.new(new Fake((s) => s.addPr(pr(1))));
    run.repoReadFails = "interrupts";
    return Effect.provide(
      Effect.gen(function* () {
        const exit = yield* Effect.exit(run.tick());
        expect(Exit.hasInterrupts(exit)).toBe(true);
      }),
      run.layer,
    );
  });

  it.effect("a world with nowhere to show it records nothing, and fails nothing", () =>
    Effect.gen(function* () {
      yield* Effect.gen(function* () {
        yield* (yield* RepoStatus).setRepoRead(true, defaultSettings());
      }).pipe(Effect.provide(RepoStatus.off));
    }),
  );
});
