// The reviewer's round-3 tests of R3-F1, as written, but for one line marked "Changed".
// biome-ignore-all lint/complexity/noCommaOperator: the reviewer's storage fakes, kept as written
// biome-ignore-all lint/suspicious/noAssignInExpressions: the reviewer's storage fakes, kept as written
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Semaphore from "effect/Semaphore";
import { TestClock } from "effect/testing";
import type * as J from "../src/job.ts";
import * as O from "../src/RunnerObject.ts";
import * as R from "../src/runner.ts";

const req: J.Request = {
  requesterTag: "queue",
  installationId: 7,
  repoId: 42,
  requesterId: "w1",
  prNumber: 5,
  expectedHead: "a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0",
  task: "review",
  // Changed: params added, as a review now requires (R3-F5).
  params: {
    answered: [],
    sent_back: [],
    since: null,
    reviewed: null,
    depth: "standard",
    max_turns: 100,
  },
  agent: true,
  publishMode: "move",
  trunk: "main",
  trunkSha: "7".repeat(40),
  base: null,
  upstream: null,
  update: "rebase",
  settings: {
    provider: "anthropic",
    model: "claude-opus-5-5",
    effort: "medium",
    verify: [],
    settingsUrl: null,
    onPlan: false,
  },
};
const pr: J.Pr = {
  number: 5,
  baseRepoId: 42,
  baseFullName: "o/r",
  headSha: "a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0",
  headRepoId: 42,
  headFullName: "o/r",
  headRef: "feat",
  maintainerCanModify: true,
  title: "t",
  body: "",
};

describe("R3-F1: settle storage failure loses alarm or hangs start()", () => {
  it.effect("does not swallow storage failure in settle and return Success with alarm=null", () =>
    Effect.gen(function* () {
      const s = {
        job: undefined as R.Job | undefined,
        owed: [] as Array<O.Owed>,
        nextId: 1,
        last: 0,
        alarm: null as number | null,
      };
      const lock = Semaphore.makeUnsafe(1);
      let failNextTxn = false;
      const storage: O.Storage = {
        job: Effect.sync(() => s.job),
        putJob: (j) =>
          Effect.sync(() => {
            s.job = j;
          }),
        owed: Effect.sync(() => [...s.owed]),
        owe: (cs, at) =>
          Effect.sync(() => {
            for (const command of cs) s.owed.push({ id: s.nextId++, command, at, tries: 0 });
          }),
        retry: (id, at) =>
          Effect.sync(() => {
            s.owed = s.owed.map((o) => (o.id === id ? { ...o, at, tries: o.tries + 1 } : o));
          }),
        strike: (id) =>
          Effect.sync(() => {
            s.owed = s.owed.filter((o) => o.id !== id);
          }),
        lastAttempt: Effect.sync(() => s.last),
        setLastAttempt: (n) =>
          Effect.sync(() => {
            s.last = n;
          }),
        purge: () => Effect.void,
        transaction: (e) =>
          Semaphore.withPermit(
            lock,
            Effect.suspend(() =>
              failNextTxn ? ((failNextTxn = false), Effect.fail("sqlite busy" as never)) : e,
            ),
          ),
      };
      const alarm: O.Alarm = {
        get: Effect.sync(() => s.alarm),
        set: (at) =>
          Effect.sync(() => {
            s.alarm = at;
          }),
        delete: Effect.sync(() => {
          s.alarm = null;
        }),
      };
      const world: O.World = {
        run: (c) =>
          c._tag === "AcquireLease"
            ? Effect.succeed({ _tag: "LeaseAcquired", attempt: c.attempt })
            : c._tag === "ReadPr"
              ? Effect.succeed({ _tag: "PrRead", attempt: c.attempt, pr })
              : c._tag === "StartContainer"
                ? Effect.succeed({ _tag: "ContainerStarted", attempt: c.attempt, run: c.run })
                : Effect.succeed(undefined),
      };
      const obj = yield* O.serve(storage, alarm, world);
      yield* obj.start(req, "d1");
      // SpecFetched arrives at t = 30_000 (exact booting tickAt): alarm stays due at 30_000.
      yield* TestClock.adjust(R.TICK_MS);
      yield* obj.event({ _tag: "SpecFetched", attempt: 1, run: 1 });
      expect(R.stateOf(s.job as R.Job)).toBe("Running:working");
      // Changed from `toBe(R.TICK_MS)`: an alarm due is kept only while something is due, so it
      // now moves to the new state's tick. The attack below runs unchanged.
      expect(s.alarm).toBe(2 * R.TICK_MS);
      // workerd fires alarm (clearing s.alarm = null); settle's txn fails.
      s.alarm = null;
      // Skip tick's txn (1) and owedRun's txn (2), fail settle's txn (3):
      let txnCount = 0;
      const origTxn = storage.transaction;
      (storage as { transaction: O.Storage["transaction"] }).transaction = (e) =>
        ++txnCount === 3 ? Effect.fail("sqlite busy" as never) : origTxn(e);
      const exit = yield* Effect.exit(obj.alarm);
      // Either alarm must fail (so workerd retries it) or s.alarm must be re-armed!
      expect(Exit.isFailure(exit) || s.alarm !== null).toBe(true);
    }),
  );

  it.effect("resolves waiters on settled even if settle's storage.transaction dies", () =>
    Effect.gen(function* () {
      const s = {
        job: undefined as R.Job | undefined,
        owed: [] as Array<O.Owed>,
        nextId: 1,
        last: 0,
        alarm: null as number | null,
      };
      const lock = Semaphore.makeUnsafe(1);
      let dieInSettle = false;
      let holdStart = true;
      let releaseStart!: () => void;
      const held = new Promise<void>((r) => {
        releaseStart = r;
      });
      const storage: O.Storage = {
        job: Effect.sync(() => s.job),
        putJob: (j) =>
          Effect.sync(() => {
            s.job = j;
          }),
        owed: Effect.sync(() => [...s.owed]),
        owe: (cs, at) =>
          Effect.sync(() => {
            for (const command of cs) s.owed.push({ id: s.nextId++, command, at, tries: 0 });
          }),
        retry: (id, at) =>
          Effect.sync(() => {
            s.owed = s.owed.map((o) => (o.id === id ? { ...o, at, tries: o.tries + 1 } : o));
          }),
        strike: (id) =>
          Effect.sync(() => {
            s.owed = s.owed.filter((o) => o.id !== id);
          }),
        lastAttempt: Effect.sync(() => s.last),
        setLastAttempt: (n) =>
          Effect.sync(() => {
            s.last = n;
          }),
        purge: () => Effect.void,
        transaction: (e) =>
          Semaphore.withPermit(
            lock,
            Effect.suspend(() =>
              dieInSettle ? ((dieInSettle = false), Effect.die("sqlite error")) : e,
            ),
          ),
      };
      const alarm: O.Alarm = {
        get: Effect.sync(() => s.alarm),
        set: (at) =>
          Effect.sync(() => {
            s.alarm = at;
          }),
        delete: Effect.sync(() => {
          s.alarm = null;
        }),
      };
      const world: O.World = {
        run: (c) =>
          c._tag === "AcquireLease"
            ? Effect.andThen(
                holdStart ? Effect.promise(() => held) : Effect.void,
                // Changed: `as const` added, so the literal tag types as the event it is.
                Effect.succeed({ _tag: "LeaseAcquired", attempt: c.attempt } as const),
              )
            : c._tag === "ReadPr"
              ? Effect.succeed({ _tag: "PrRead", attempt: c.attempt, pr })
              : c._tag === "StartContainer"
                ? Effect.succeed({ _tag: "ContainerStarted", attempt: c.attempt, run: c.run })
                : Effect.succeed(undefined),
      };
      const obj = yield* O.serve(storage, alarm, world);
      // Trigger a drain via alarm while start() arrives and awaits settled().
      s.owed.push({
        id: 99,
        command: { _tag: "AcquireLease", attempt: 0, acceptedAt: 0 },
        at: 0,
        tries: 0,
      });
      const alarmFiber = yield* Effect.forkChild(obj.alarm);
      yield* Effect.yieldNow;
      const startFiber = yield* Effect.forkChild(obj.start(req, "d1"));
      yield* Effect.yieldNow;
      holdStart = false;
      dieInSettle = true;
      releaseStart();
      yield* Fiber.await(alarmFiber);
      for (let i = 0; i < 20; i++) yield* Effect.yieldNow;
      expect(startFiber.pollUnsafe()).not.toBeUndefined();
    }),
  );
});
