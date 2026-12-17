import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Semaphore from "effect/Semaphore";
import { TestClock } from "effect/testing";
import type * as J from "../src/job.ts";
import * as O from "../src/RunnerObject.ts";
import type * as R from "../src/runner.ts";

const request: J.Request = {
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

const makeStorage = () => {
  const s = {
    job: undefined as R.Job | undefined,
    owed: [] as Array<O.Owed>,
    nextId: 1,
    last: 0,
    alarm: null as number | null,
  };
  const lock = Semaphore.makeUnsafe(1);
  const storage: O.Storage = {
    job: Effect.sync(() => s.job),
    putJob: (job) =>
      Effect.sync(() => {
        s.job = job;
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
    purge: (attempt) =>
      Effect.sync(() => {
        if (s.job !== undefined && s.job.attempt > attempt) return;
        s.job = undefined;
      }),
    transaction: (effect) => Semaphore.withPermit(lock, effect),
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
  return { s, storage, alarm };
};

describe("RunnerObject alarm must not spin at now while a command is in flight", () => {
  it.effect(
    "does not re-arm alarm at now and flood runner_owed when a command takes >= retryAfter(0) (5s)",
    () =>
      Effect.gen(function* () {
        const { s, storage, alarm } = makeStorage();
        const inStart = yield* Deferred.make<void>();
        const finishStart = yield* Deferred.make<void>();
        const world: O.World = {
          run: (c) => {
            if (c._tag === "AcquireLease")
              return Effect.succeed({ _tag: "LeaseAcquired", attempt: c.attempt });
            if (c._tag === "ReadPr")
              return Effect.succeed({ _tag: "PrRead", attempt: c.attempt, pr });
            if (c._tag === "StartContainer")
              return Effect.andThen(
                Deferred.succeed(inStart, undefined),
                Effect.as(Deferred.await(finishStart), {
                  _tag: "ContainerStarted",
                  attempt: c.attempt,
                  run: c.run,
                } as const),
              );
            return Effect.succeed(undefined);
          },
        };

        const obj = yield* O.serve(storage, alarm, world);
        const started = yield* Effect.forkChild(obj.start(request, "d1"));
        yield* Deferred.await(inStart);
        // StartContainer is in flight with retry at t = 5_000.
        expect(s.alarm).toBe(5_000);

        // At t = 5_000, StartContainer is still in flight (e.g. cold start taking 6s).
        // Simulate workerd firing the alarm (clearing alarm to null first).
        yield* TestClock.adjust(5_000);
        let fires = 0;
        while (s.alarm !== null && s.alarm <= 5_000 && fires < 10) {
          s.alarm = null;
          yield* obj.alarm;
          fires++;
        }

        yield* Deferred.succeed(finishStart, undefined);
        yield* Fiber.join(started);

        // As #517 proved, an alarm handler that leaves alarm === now fires again immediately in
        // workerd, spinning until the in-flight command finishes and flooding runner_owed.
        expect(fires).toBe(1);
        expect(s.alarm === null || s.alarm > 5_000).toBe(true);
      }),
  );

  it.effect(
    "does not set alarm === now while draining the first of two commands due at the same time",
    () =>
      Effect.gen(function* () {
        const { s, storage, alarm } = makeStorage();
        let failFirst = true;
        const inStop = yield* Deferred.make<void>();
        const finishStop = yield* Deferred.make<void>();
        const world: O.World = {
          run: (c) => {
            if (c._tag === "AcquireLease")
              return Effect.succeed({ _tag: "LeaseAcquired", attempt: c.attempt });
            if (c._tag === "ReadPr")
              return Effect.succeed({ _tag: "PrRead", attempt: c.attempt, pr });
            if (c._tag === "StartContainer")
              return Effect.succeed({ _tag: "ContainerStarted", attempt: c.attempt, run: c.run });
            if (c._tag === "StopContainer") {
              if (failFirst) {
                failFirst = false;
                return Effect.fail("transient");
              }
              return Effect.andThen(
                Deferred.succeed(inStop, undefined),
                Effect.as(Deferred.await(finishStop), undefined),
              );
            }
            if (c._tag === "CheckContainer") return Effect.fail("transient");
            return Effect.succeed(undefined);
          },
        };

        const obj = yield* O.serve(storage, alarm, world);
        yield* obj.start(request, "d1");
        yield* obj.event({ _tag: "SpecFetched", attempt: 1, run: 1 });
        // Cancel owes [StopContainer, CheckContainer] at t = 5_000; both fail once so both stay due at 5_000.
        yield* obj.event({ _tag: "Cancel", digest: "d1" });
        expect(s.owed.map((o) => o.command._tag)).toEqual(["StopContainer", "CheckContainer"]);
        expect(s.alarm).toBe(5_000);

        // At t = 5_000, alarm fires: owedRun picks StopContainer (sets its retry to 15_000),
        // but CheckContainer still has at === 5_000, so schedule sets alarm === 5_000 (now)!
        yield* TestClock.adjust(5_000);
        s.alarm = null;
        const ticking = yield* Effect.forkChild(obj.alarm);
        yield* Deferred.await(inStop);

        // Even while StopContainer is in flight for just 1ms, alarm was already set to now (5_000),
        // which causes workerd to immediately re-fire alarm() in a spin loop.
        const alarmDuringInFlight = s.alarm;
        yield* Deferred.succeed(finishStop, undefined);
        yield* Fiber.join(ticking);

        expect(alarmDuringInFlight === null || alarmDuringInFlight > 5_000).toBe(true);
      }),
  );
});
