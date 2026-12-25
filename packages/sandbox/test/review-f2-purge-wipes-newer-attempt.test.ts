import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Semaphore from "effect/Semaphore";
import { TestClock } from "effect/testing";
import type * as J from "../src/job.ts";
import * as O from "../src/RunnerObject.ts";
import * as R from "../src/runner.ts";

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

describe("Purge does not wipe owed commands of a newer attempt", () => {
  it.effect(
    "preserves attempt 2's owed Revoke and ReleaseLease when attempt 2 rolls back during attempt 1's Purge",
    () =>
      Effect.gen(function* () {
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

        let purgeDue = false;
        const inPurge = yield* Deferred.make<void>();
        const finishPurge = yield* Deferred.make<void>();
        const released: Array<number> = [];
        const world: O.World = {
          run: (c) => {
            if (c._tag === "AcquireLease")
              return Effect.succeed({ _tag: "LeaseAcquired", attempt: c.attempt });
            if (c._tag === "ReadPr")
              return Effect.succeed({ _tag: "PrRead", attempt: c.attempt, pr });
            if (c._tag === "StartContainer")
              return Effect.succeed({ _tag: "ContainerStarted", attempt: c.attempt, run: c.run });
            if (c._tag === "CheckContainer")
              return Effect.succeed({
                _tag: "ContainerStatus",
                attempt: c.attempt,
                run: c.run,
                check: c.check,
                running: false,
              });
            if (c._tag === "Deliver") return Effect.succeed({ _tag: "Ack", attempt: c.attempt });
            if (c._tag === "ReleaseLease")
              return Effect.sync(() => {
                released.push(c.attempt);
                return undefined;
              });
            // Adapted: the object purges in one transaction of its own, which no start can
            // interleave with; attempt 1's Revoke, owed ahead of its Purge, is paused instead.
            if (c._tag === "Revoke" && c.attempt === 1 && purgeDue)
              return Effect.andThen(
                Deferred.succeed(inPurge, undefined),
                Effect.as(Deferred.await(finishPurge), undefined),
              );
            return Effect.succeed(undefined);
          },
        };

        const obj = yield* O.serve(storage, alarm, world);
        yield* obj.start(request, "d1");
        yield* obj.event({ _tag: "SpecFetched", attempt: 1, run: 1 });
        yield* obj.event({
          _tag: "Done",
          attempt: 1,
          run: 1,
          result: { _tag: "Output", output: "{}" },
        });
        expect(s.job?.phase._tag).toBe("Delivered");

        // Trigger attempt 1's Purge and pause while world.run(Purge) is in flight.
        yield* TestClock.adjust(R.PURGE_AFTER_MS);
        purgeDue = true;
        s.alarm = null;
        const purging = yield* Effect.forkChild(obj.alarm);
        yield* Deferred.await(inPurge);

        // Attempt 2 begins while attempt 1's Purge is still running, then rolls back on STALE_MS,
        // leaving job === undefined with attempt 2's Revoke and ReleaseLease owed.
        const start2 = yield* Effect.forkChild(obj.start(request, "d2"));
        yield* Effect.yieldNow;
        expect(s.last).toBe(2);
        expect(s.job?.attempt).toBe(2);
        yield* TestClock.adjust(R.STALE_MS);
        yield* obj.event({ _tag: "Alarm" });
        expect(s.job).toBeUndefined();
        expect(
          s.owed.some((o) => o.command._tag === "ReleaseLease" && o.command.attempt === 2),
        ).toBe(true);

        // Now attempt 1's Purge completes: it must NOT delete attempt 2's owed ReleaseLease!
        yield* Deferred.succeed(finishPurge, undefined);
        yield* Fiber.join(purging);
        yield* Fiber.join(start2);
        expect(released).toContain(2);
      }),
  );
});
